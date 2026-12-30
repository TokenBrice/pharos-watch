import {
  DexMeasuredExecutionTargetSchema,
  type DexMeasuredExecutionProfile,
  type DexMeasuredExecutionTarget,
} from "@shared/types/measured-execution";
import { isRecord } from "@shared/lib/type-guards";
import { sleepWithSignal, throwIfAborted } from "../../lib/abort";
import {
  D1_HEAVY_STATEMENT_IDLE_RATIO,
  D1_RESOURCE_WINDOW_MS,
  runWithOverloadRetry,
  type OverloadRetryOptions,
} from "../../lib/d1-overload-retry";
import { parseJson } from "../../lib/json-parse";
import { parsePersistedJson } from "./generation-store";

/** Matches D1 CHECK (payload_bytes > 0 AND payload_bytes <= 196608) and scoring-stage chunks. */
export const DEX_MEASURED_COHORT_MAX_PAYLOAD_BYTES = 192 * 1024;
/** Bound per-batch D1 statement count and serialized payload transfer well below the 1 MB envelope. */
const DEX_MEASURED_COHORT_WRITE_BATCH_MAX_STATEMENTS = 16;
const DEX_MEASURED_COHORT_WRITE_BATCH_MAX_BYTES = 512 * 1024;
/** Bound paged cohort reads for target inventory and empty-pool quarantine scans. */
export const DEX_MEASURED_COHORT_READ_PAGE_SIZE = 16;
/** Bound requested part tuples per D1 .all() call alongside the 384 KiB payload byte cap. */
export const DEX_MEASURED_COHORT_FETCH_MAX_PARTS = 32;
/** Bound raw cohort JSON loaded in one evidence or history batch to avoid multi-MB spikes. */
export const DEX_MEASURED_HISTORY_COHORT_BATCH_MAX_BYTES = 384 * 1024;
// Bound the metadata read for partial consumers independently of how many
// targets are packed into each part, including unrelated coin cohorts.
const SUBSET_MAX_INDEX_PARTS = 1_600;
export class MeasuredTargetReadLimitError extends Error {}

const textEncoder = new TextEncoder();

const INSERT_TARGET_COHORT_SQL = `INSERT INTO dex_measured_execution_target_cohorts
  (generation_id, stablecoin_id, part, payload_json, payload_bytes, record_count, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(generation_id, stablecoin_id, part) DO UPDATE SET
  payload_json = excluded.payload_json,
  payload_bytes = excluded.payload_bytes,
  record_count = excluded.record_count,
  created_at = excluded.created_at`;

const INSERT_QUOTE_COHORT_SQL = `INSERT INTO dex_measured_execution_quote_cohorts
  (generation_id, stablecoin_id, part, payload_json, payload_bytes, record_count, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(generation_id, stablecoin_id, part) DO UPDATE SET
  payload_json = excluded.payload_json,
  payload_bytes = excluded.payload_bytes,
  record_count = excluded.record_count,
  created_at = excluded.created_at`;

const SELECT_TARGET_COHORT_PARTS_SQL = `SELECT c.generation_id, c.stablecoin_id, c.part, c.payload_json, c.payload_bytes, c.record_count
  FROM json_each(?) r
  CROSS JOIN dex_measured_execution_target_cohorts c
  WHERE c.generation_id = CAST(json_extract(r.value, '$[0]') AS TEXT)
    AND c.stablecoin_id = CAST(json_extract(r.value, '$[1]') AS TEXT)
    AND c.part = CAST(json_extract(r.value, '$[2]') AS INTEGER)`;

const SELECT_QUOTE_COHORT_PARTS_SQL = `SELECT c.generation_id, c.stablecoin_id, c.part, c.payload_json, c.payload_bytes, c.record_count
  FROM json_each(?) r
  CROSS JOIN dex_measured_execution_quote_cohorts c
  WHERE c.generation_id = CAST(json_extract(r.value, '$[0]') AS TEXT)
    AND c.stablecoin_id = CAST(json_extract(r.value, '$[1]') AS TEXT)
    AND c.part = CAST(json_extract(r.value, '$[2]') AS INTEGER)`;

export interface MeasuredCohortPartRef {
  generationId: string;
  stablecoinId: string;
  part: number;
  payloadBytes: number;
}

export interface MeasuredCohortRow {
  generation_id: string;
  stablecoin_id: string;
  part: number;
  payload_json: string;
  payload_bytes: number;
  record_count: number;
}

export interface PackedMeasuredCohortPart {
  stablecoinId: string;
  part: number;
  payloadJson: string;
  payloadBytes: number;
  recordCount: number;
}

export interface PersistedMeasuredQuoteCohortRecord {
  targetGenerationId: string;
  targetId: string;
  stablecoinId: string;
  adapterProfileId: string;
  protocol: string;
  chain: string;
  poolId: string;
  status: "measured" | "failed";
  failureReason: string | null;
  quotedAt: number | null;
  blockNumber: number | null;
  profile: DexMeasuredExecutionProfile | null;
  rawPayload: unknown | null;
}

export function compareMeasuredKey(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

export function packMeasuredCohortParts<T>(
  items: readonly T[],
  options: {
    getStablecoinId: (item: T) => string;
    getTargetId: (item: T) => string;
    label: string;
    maxPayloadBytes?: number;
  },
): PackedMeasuredCohortPart[] {
  const maxPayloadBytes = options.maxPayloadBytes ?? DEX_MEASURED_COHORT_MAX_PAYLOAD_BYTES;
  if (!Number.isInteger(maxPayloadBytes) || maxPayloadBytes <= 2 || maxPayloadBytes > DEX_MEASURED_COHORT_MAX_PAYLOAD_BYTES) {
    throw new RangeError(
      `${options.label} cohort maxPayloadBytes must be an integer in [3, ${DEX_MEASURED_COHORT_MAX_PAYLOAD_BYTES}]`,
    );
  }
  const byCoin = new Map<string, T[]>();
  for (const item of items) {
    const coinId = options.getStablecoinId(item);
    const group = byCoin.get(coinId);
    if (group) group.push(item);
    else byCoin.set(coinId, [item]);
  }
  const coinIds = [...byCoin.keys()].sort(compareMeasuredKey);
  const parts: PackedMeasuredCohortPart[] = [];
  for (const stablecoinId of coinIds) {
    const group = byCoin.get(stablecoinId)!;
    group.sort((left, right) => compareMeasuredKey(options.getTargetId(left), options.getTargetId(right)));
    let part = 0;
    let currentItems: string[] = [];
    let currentBytes = 2; // "[]"
    const flush = () => {
      if (currentItems.length === 0) return;
      const payloadJson = `[${currentItems.join(",")}]`;
      const payloadBytes = utf8ByteLength(payloadJson);
      if (payloadBytes !== currentBytes || payloadBytes > maxPayloadBytes) {
        throw new Error(
          `${options.label} cohort part ${stablecoinId}#${part} byte check failed: actual=${payloadBytes} cap=${maxPayloadBytes}`,
        );
      }
      parts.push({
        stablecoinId,
        part,
        payloadJson,
        payloadBytes,
        recordCount: currentItems.length,
      });
      part += 1;
      currentItems = [];
      currentBytes = 2;
    };
    for (const item of group) {
      const serialized = JSON.stringify(item);
      const itemBytes = utf8ByteLength(serialized);
      if (itemBytes + 2 > maxPayloadBytes) {
        throw new Error(
          `${options.label} cohort record ${options.getTargetId(item)} (${stablecoinId}) exceeds ${maxPayloadBytes} bytes (${itemBytes + 2} bytes)`,
        );
      }
      const nextBytes = currentItems.length === 0 ? 2 + itemBytes : currentBytes + 1 + itemBytes;
      if (currentItems.length > 0 && nextBytes > maxPayloadBytes) {
        flush();
      }
      currentItems.push(serialized);
      currentBytes = currentItems.length === 1 ? 2 + itemBytes : currentBytes + 1 + itemBytes;
    }
    flush();
  }
  return parts;
}

async function writeCohortStatementBatches(
  db: D1Database,
  sql: string,
  generationId: string,
  parts: readonly PackedMeasuredCohortPart[],
  createdAt: number,
  signal?: AbortSignal,
): Promise<void> {
  if (parts.length === 0) return;
  let pending: D1PreparedStatement[] = [];
  let pendingBytes = 0;
  const flush = async () => {
    if (pending.length === 0) return;
    throwIfAborted(signal);
    const batch = pending;
    pending = [];
    pendingBytes = 0;
    await runWithOverloadRetry(() => db.batch(batch), 3, signal, { waitOutResourceWindow: true });
  };
  for (const part of parts) {
    if (
      pending.length > 0 &&
      (pending.length >= DEX_MEASURED_COHORT_WRITE_BATCH_MAX_STATEMENTS ||
        pendingBytes + part.payloadBytes > DEX_MEASURED_COHORT_WRITE_BATCH_MAX_BYTES)
    ) {
      await flush();
    }
    pending.push(
      db.prepare(sql).bind(
        generationId,
        part.stablecoinId,
        part.part,
        part.payloadJson,
        part.payloadBytes,
        part.recordCount,
        createdAt,
      ),
    );
    pendingBytes += part.payloadBytes;
  }
  await flush();
}

export function writeTargetCohortRows(
  db: D1Database,
  generationId: string,
  parts: readonly PackedMeasuredCohortPart[],
  createdAt: number,
  signal?: AbortSignal,
): Promise<void> {
  return writeCohortStatementBatches(db, INSERT_TARGET_COHORT_SQL, generationId, parts, createdAt, signal);
}

export function writeQuoteCohortRows(
  db: D1Database,
  generationId: string,
  parts: readonly PackedMeasuredCohortPart[],
  createdAt: number,
  signal?: AbortSignal,
): Promise<void> {
  return writeCohortStatementBatches(db, INSERT_QUOTE_COHORT_SQL, generationId, parts, createdAt, signal);
}

function validateCohortEnvelopeMetadata(row: MeasuredCohortRow): boolean {
  return (
    Number.isInteger(row.part) &&
    row.part >= 0 &&
    Number.isInteger(row.record_count) &&
    row.record_count > 0 &&
    Number.isInteger(row.payload_bytes) &&
    row.payload_bytes > 0 &&
    row.payload_bytes <= DEX_MEASURED_COHORT_MAX_PAYLOAD_BYTES &&
    utf8ByteLength(row.payload_json) === row.payload_bytes
  );
}

function parseQuoteCohortRecord(
  raw: unknown,
  expectedStablecoinId: string,
): PersistedMeasuredQuoteCohortRecord | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.targetGenerationId !== "string" ||
    raw.targetGenerationId.length === 0 ||
    typeof raw.targetId !== "string" ||
    raw.targetId.length === 0 ||
    raw.stablecoinId !== expectedStablecoinId ||
    typeof raw.adapterProfileId !== "string" ||
    typeof raw.protocol !== "string" ||
    typeof raw.chain !== "string" ||
    typeof raw.poolId !== "string" ||
    (raw.status !== "measured" && raw.status !== "failed") ||
    (raw.failureReason !== null && raw.failureReason !== undefined && typeof raw.failureReason !== "string") ||
    (raw.quotedAt !== null && raw.quotedAt !== undefined && typeof raw.quotedAt !== "number") ||
    (raw.blockNumber !== null && raw.blockNumber !== undefined && typeof raw.blockNumber !== "number") ||
    (raw.profile !== null && raw.profile !== undefined && !isRecord(raw.profile))
  ) {
    return null;
  }
  return {
    targetGenerationId: raw.targetGenerationId,
    targetId: raw.targetId,
    stablecoinId: raw.stablecoinId,
    adapterProfileId: raw.adapterProfileId,
    protocol: raw.protocol,
    chain: raw.chain,
    poolId: raw.poolId,
    status: raw.status,
    failureReason: raw.failureReason ?? null,
    quotedAt: raw.quotedAt ?? null,
    blockNumber: raw.blockNumber ?? null,
    profile: (raw.profile as DexMeasuredExecutionProfile | null | undefined) ?? null,
    rawPayload: raw.rawPayload ?? null,
  };
}

export function decodeTargetCohortRow(row: MeasuredCohortRow, label: string): DexMeasuredExecutionTarget[] {
  if (!validateCohortEnvelopeMetadata(row)) {
    throw new Error(`${label} target cohort ${row.stablecoin_id}#${row.part} failed integrity check`);
  }
  const parsed = parsePersistedJson(row.payload_json, `${label} target cohort JSON`);
  if (!Array.isArray(parsed) || parsed.length !== row.record_count) {
    throw new Error(`${label} target cohort ${row.stablecoin_id}#${row.part} record count mismatch`);
  }
  return parsed.map((item) => {
    const target = DexMeasuredExecutionTargetSchema.parse(item);
    if (target.stablecoinId !== row.stablecoin_id) {
      throw new Error(
        `${label} target cohort ${row.stablecoin_id}#${row.part} contains foreign coin ${target.stablecoinId}`,
      );
    }
    return target;
  });
}

export function decodeQuoteCohortRow(row: MeasuredCohortRow, label: string): PersistedMeasuredQuoteCohortRecord[] {
  if (!validateCohortEnvelopeMetadata(row)) {
    throw new Error(`${label} quote cohort ${row.stablecoin_id}#${row.part} failed integrity check`);
  }
  const parsed = parsePersistedJson(row.payload_json, `${label} quote cohort JSON`);
  if (!Array.isArray(parsed) || parsed.length !== row.record_count) {
    throw new Error(`${label} quote cohort ${row.stablecoin_id}#${row.part} record count mismatch`);
  }
  return parsed.map((item) => {
    const record = parseQuoteCohortRecord(item, row.stablecoin_id);
    if (!record) {
      throw new Error(`${label} quote cohort ${row.stablecoin_id}#${row.part} contains a malformed record`);
    }
    return record;
  });
}

export function tryDecodeTargetCohortPayload(row: MeasuredCohortRow): unknown[] | null {
  if (!validateCohortEnvelopeMetadata(row)) return null;
  const parsed = parseJson(row.payload_json, { onFailure: () => undefined });
  if (!parsed.ok || !Array.isArray(parsed.value) || parsed.value.length !== row.record_count) return null;
  const items: unknown[] = [];
  for (const item of parsed.value) items.push(item);
  return items;
}

export function tryDecodeQuoteCohortRow(row: MeasuredCohortRow): PersistedMeasuredQuoteCohortRecord[] | null {
  if (!validateCohortEnvelopeMetadata(row)) return null;
  const parsed = parseJson(row.payload_json, { onFailure: () => undefined });
  if (!parsed.ok || !Array.isArray(parsed.value) || parsed.value.length !== row.record_count) return null;
  const records: PersistedMeasuredQuoteCohortRecord[] = [];
  for (const item of parsed.value) {
    const record = parseQuoteCohortRecord(item, row.stablecoin_id);
    if (!record) return null;
    records.push(record);
  }
  return records;
}

export function assertSequentialCohortParts(
  rows: readonly Pick<MeasuredCohortRow, "stablecoin_id" | "part">[],
  label: string,
  nextPartByCoin = new Map<string, number>(),
): void {
  for (const row of rows) {
    const expected = nextPartByCoin.get(row.stablecoin_id) ?? 0;
    if (row.part !== expected) {
      throw new Error(
        `${label} cohort part sequence gap for ${row.stablecoin_id}: expected=${expected} actual=${row.part}`,
      );
    }
    nextPartByCoin.set(row.stablecoin_id, expected + 1);
  }
}

export function packCohortPartsIntoByteBoundedBatches(
  parts: readonly MeasuredCohortPartRef[],
  maxPartsPerBatch = DEX_MEASURED_COHORT_FETCH_MAX_PARTS,
  maxBytesPerBatch = DEX_MEASURED_HISTORY_COHORT_BATCH_MAX_BYTES,
): MeasuredCohortPartRef[][] {
  const batches: MeasuredCohortPartRef[][] = [];
  let current: MeasuredCohortPartRef[] = [];
  let currentBytes = 0;
  for (const part of parts) {
    const partBytes = Math.max(0, part.payloadBytes);
    if (
      current.length > 0 &&
      (current.length >= maxPartsPerBatch || currentBytes + partBytes > maxBytesPerBatch)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(part);
    currentBytes += partBytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function compareCohortRowOrder(left: MeasuredCohortRow, right: MeasuredCohortRow): number {
  if (left.generation_id !== right.generation_id) {
    return compareMeasuredKey(left.generation_id, right.generation_id);
  }
  if (left.stablecoin_id !== right.stablecoin_id) {
    return compareMeasuredKey(left.stablecoin_id, right.stablecoin_id);
  }
  return left.part - right.part;
}

async function fetchCohortPartBatchWithMetrics(
  db: D1Database,
  kind: "target" | "quote",
  parts: readonly MeasuredCohortPartRef[],
  signal?: AbortSignal,
  retryOptions?: OverloadRetryOptions,
): Promise<{ rows: MeasuredCohortRow[]; sqlDurationMs: number | null }> {
  if (parts.length === 0) return { rows: [], sqlDurationMs: null };
  const sql = kind === "target" ? SELECT_TARGET_COHORT_PARTS_SQL : SELECT_QUOTE_COHORT_PARTS_SQL;
  const tuplesJson = JSON.stringify(parts.map((part) => [part.generationId, part.stablecoinId, part.part]));
  let retried = false;
  const result = await runWithOverloadRetry(
    () => db.prepare(sql).bind(tuplesJson).all<MeasuredCohortRow>(),
    3,
    signal,
    {
      ...retryOptions,
      onRetryWait(delayMs, info) {
        retried = true;
        retryOptions?.onRetryWait?.(delayMs, info);
      },
    },
  );
  const rows = (result.results ?? []).slice();
  rows.sort(compareCohortRowOrder);
  // Only the final attempt reports SQL time. After a refusal, pace by the whole batch instead.
  if (retried) return { rows, sqlDurationMs: null };
  const duration = [result.meta?.timings?.sql_duration_ms, result.meta?.duration].find(
    (ms) => typeof ms === "number" && Number.isFinite(ms) && ms >= 0,
  );
  return { rows, sqlDurationMs: duration ?? null };
}

export async function fetchTargetCohortPartBatch(
  db: D1Database,
  parts: readonly MeasuredCohortPartRef[],
  signal?: AbortSignal,
  retryOptions?: OverloadRetryOptions,
): Promise<MeasuredCohortRow[]> {
  return (await fetchCohortPartBatchWithMetrics(db, "target", parts, signal, retryOptions)).rows;
}

export async function fetchQuoteCohortPartBatch(
  db: D1Database,
  parts: readonly MeasuredCohortPartRef[],
  signal?: AbortSignal,
  retryOptions?: OverloadRetryOptions,
): Promise<MeasuredCohortRow[]> {
  return (await fetchCohortPartBatchWithMetrics(db, "quote", parts, signal, retryOptions)).rows;
}

export async function fetchCohortStreamBatch(
  db: D1Database,
  kind: "target" | "quote",
  parts: readonly MeasuredCohortPartRef[],
  signal?: AbortSignal,
) {
  const batchStartedAtMs = Date.now();
  const { rows, sqlDurationMs } = await fetchCohortPartBatchWithMetrics(db, kind, parts, signal, {
    waitOutResourceWindow: true,
  });
  // Pace SQL work independently of binding latency when D1 reports execution time.
  const batchElapsedMs = Math.max(0, Date.now() - batchStartedAtMs);
  const idleMs = Math.min(D1_RESOURCE_WINDOW_MS, (sqlDurationMs ?? batchElapsedMs) * D1_HEAVY_STATEMENT_IDLE_RATIO);
  return { rows, idleMs };
}

export async function streamTargetCohortRows(input: {
  db: D1Database;
  generationId: string;
  label: string;
  pageSize?: number;
  /** A consumer may need only specific coins, but still needs a complete inventory index. */
  subset?: { stablecoinIds: ReadonlySet<string>; expectedCount: number; maxBytes: number };
  signal?: AbortSignal;
  onRow: (row: MeasuredCohortRow) => void;
}): Promise<void> {
  const pageSize = input.pageSize ?? DEX_MEASURED_COHORT_READ_PAGE_SIZE;
  const metaResult = await runWithOverloadRetry(
    () =>
      input.db
        .prepare(
          `SELECT stablecoin_id, part, payload_bytes, record_count
           FROM dex_measured_execution_target_cohorts
           WHERE generation_id = ?
           ORDER BY stablecoin_id ASC, part ASC LIMIT ?`,
        )
        .bind(input.generationId, input.subset ? SUBSET_MAX_INDEX_PARTS + 1 : -1)
        .all<Pick<MeasuredCohortRow, "stablecoin_id" | "part" | "payload_bytes" | "record_count">>(),
    3,
    input.signal,
    { waitOutResourceWindow: true },
  );
  let metaRows = metaResult.results ?? [];
  if (input.subset && metaRows.length > SUBSET_MAX_INDEX_PARTS) {
    throw new MeasuredTargetReadLimitError(`${input.label} target index exceeds its read limit`);
  }
  assertSequentialCohortParts(metaRows, input.label);
  if (input.subset) {
    const { stablecoinIds, expectedCount, maxBytes } = input.subset;
    if (metaRows.some(row => !Number.isSafeInteger(row.record_count) || row.record_count <= 0) ||
        metaRows.reduce((sum, row) => sum + row.record_count, 0) !== expectedCount) {
      throw new Error(`${input.label} target index is incomplete`);
    }
    metaRows = metaRows.filter(row => stablecoinIds.has(row.stablecoin_id));
    if (metaRows.some(row => !Number.isSafeInteger(row.payload_bytes) || row.payload_bytes <= 0)) {
      throw new Error(`${input.label} target index has invalid payload sizes`);
    }
    if (metaRows.reduce((sum, row) => sum + row.payload_bytes, 0) > maxBytes) {
      throw new MeasuredTargetReadLimitError(`${input.label} target subset exceeds its read limit`);
    }
  }
  const partBatches = packCohortPartsIntoByteBoundedBatches(
    metaRows.map((row) => ({
      generationId: input.generationId,
      stablecoinId: row.stablecoin_id,
      part: row.part,
      payloadBytes: row.payload_bytes,
    })),
    pageSize,
  );
  const nextPartByCoin = new Map<string, number>();
  let position = 0;
  for (let batchIndex = 0; batchIndex < partBatches.length; batchIndex++) {
    const partBatch = partBatches[batchIndex]!;
    const { rows, idleMs } = await fetchCohortStreamBatch(input.db, "target", partBatch, input.signal);
    if (rows.length !== partBatch.length) {
      throw new Error(`${input.label} target cohort generation ${input.generationId} is incomplete`);
    }
    assertSequentialCohortParts(rows, input.label, nextPartByCoin);
    const page: Array<MeasuredCohortRow | undefined> = rows;
    for (let index = 0; index < page.length; index++) {
      const row = page[index];
      page[index] = undefined;
      const ref = metaRows[position++]!;
      if (!row || row.generation_id !== input.generationId || row.stablecoin_id !== ref.stablecoin_id ||
          row.part !== ref.part || row.payload_bytes !== ref.payload_bytes || row.record_count !== ref.record_count) {
        throw new Error(`${input.label} target cohort no longer matches its index`);
      }
      input.onRow(row);
    }
    page.length = 0;
    if (batchIndex + 1 < partBatches.length && idleMs > 0) {
      await sleepWithSignal(idleMs, input.signal);
    }
  }
}
