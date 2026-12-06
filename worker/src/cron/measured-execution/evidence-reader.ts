import { canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import {
  DEX_MEASURED_FRESHNESS_MAX_SEC,
  DexMeasuredExecutionProfileSchema,
  DexMeasuredExecutionTargetSchema,
  getDexMeasuredExecutionFreshnessMaxSec,
  type DexMeasuredExecutionObservationHistory,
  type DexMeasuredExecutionProfile,
  type DexMeasuredExecutionTarget,
} from "@shared/types/measured-execution";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { parseJson } from "../../lib/json-parse";
import { logWorkerEvent } from "../../lib/structured-log";
import {
  assertSequentialCohortParts,
  compareMeasuredKey,
  decodeQuoteCohortRow,
  decodeTargetCohortRow,
  DEX_MEASURED_COHORT_FETCH_MAX_PARTS,
  DEX_MEASURED_HISTORY_COHORT_BATCH_MAX_BYTES,
  fetchQuoteCohortPartBatch,
  fetchTargetCohortPartBatch,
  packCohortPartsIntoByteBoundedBatches,
  tryDecodeQuoteCohortRow,
  tryDecodeTargetCohortPayload,
  type MeasuredCohortPartRef,
  type MeasuredCohortRow,
  type PersistedMeasuredQuoteCohortRecord,
} from "./cohort-store";
import {
  DEX_MEASURED_QUOTE_SURFACE, DEX_MEASURED_TARGET_SURFACE, hashMeasuredTargetIds, latestPublishedGeneration,
  latestPublishedGenerationAtOrBefore, loadSupersededQuoteGenerations, parsePersistedJson,
  resolveMeasuredExecutionStorageFormat, type MeasuredExecutionStorageFormat, type MeasuredQuoteGenerationDependency,
  type SupersededQuoteGeneration, type SurfaceGenerationRow,
} from "./generation-store";
import { summarizeDexMeasuredExecutionHistory, type DexMeasuredExecutionHistoryCycle } from "./history";
import {
  DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE, getCurveFiatMarketAssetId, hasQuotedCurveFiatMarketValuation,
} from "./valuation-admission";
// This generation-level query must cover the longest adapter-specific freshness
// window; row admission below still applies the exact per-adapter bound.
const DEX_MEASURED_HISTORY_LOOKBACK_MAX_SEC = DEX_MEASURED_FRESHNESS_MAX_SEC;
/** Preserve the full window while keeping proof-heavy history rows below the scoring graph's heap peak. */
const DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE = 16;
/** Bound raw target/profile JSON beside the assembled DEX pool graph. */
export const DEX_MEASURED_CURRENT_EVIDENCE_PAGE_SIZE = 32;
function getDexMeasuredHistoryFreshnessSec(): number {
  return getDexMeasuredExecutionFreshnessMaxSec();
}

interface QuoteRow {
  generation_id: string;
  target_generation_id: string;
  target_id: string;
  status: "measured" | "failed";
  failure_reason: string | null;
  quote_profile_json: string | null;
}

interface HistoricalQuoteRow extends QuoteRow {
  quote_published_at: number;
  target_json: string;
}

interface SparseCurrentQuoteWithTargetRow {
  target_id: string;
  target_json: string;
  /** Compatibility alias retained by test/read adapters built for dense generations. */
  generation_id?: string | null;
  quote_generation_id: string | null;
  target_generation_id: string | null;
  status: "measured" | "failed" | null;
  failure_reason: string | null;
  quote_profile_json: string | null;
}

interface QuoteGenerationSummaryRow {
  row_count: number;
  min_target_generation_id: string | null;
  max_target_generation_id: string | null;
}

interface DexMeasuredQuoteEvidenceEntry {
  quotedTarget: DexMeasuredExecutionTarget;
  status: "measured" | "failed";
  failureReason: string | null;
  profile: DexMeasuredExecutionProfile | null;
  /** Scoring-only lazy form; validated once on read and materialized per consumer target. */
  deferredProfileJson?: string;
  quoteGenerationId: string;
  targetGenerationId: string;
  resolution: "latest" | "last-known-good";
  latestFailureReason: string | null;
  observationHistory?: DexMeasuredExecutionObservationHistory;
}

export interface LoadedDexMeasuredQuoteEvidence {
  quoteGenerationId: string;
  targetGenerationId: string;
  publishedAt: number;
  byTargetId: Map<string, DexMeasuredQuoteEvidenceEntry>;
  /**
   * Per-coin (`stablecoinId -> (canonicalPoolKey -> failureReason)`) deterministic
   * failures from in-window superseded quote generations whose pool had no strictly
   * newer measured quote (e.g. target omitted or operationally failed in the latest cohort).
   */
  historicalDeterministicFailuresByStablecoin?: Map<string, Map<string, string>>;
}

const OPERATIONAL_DEX_MEASURED_FAILURE_REASONS = new Set([
  "admission-coin-group-oversized",
  "block-number-unavailable",
  "budget-deferred",
  "chain-circuit-open",
  DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE,
  "dependency-code-unavailable",
  "block-header-unavailable",
  "block-timestamp-unavailable",
  "factory-code-unavailable",
  "ng-kill-probe-unavailable",
  "pool-manager-code-unavailable",
  "pool-state-rpc-unavailable",
  "quote-call-budget-exhausted",
  "quoter-rpc-unavailable",
  "quoter-code-unavailable",
  "registry-code-unavailable",
  "request-budget-exhausted",
  "rpc-failure",
  "runtime-code-unavailable",
  "runtime-binding-unavailable",
  "runtime-deadline-exceeded",
  "state-view-code-unavailable",
]);

export function isOperationalDexMeasuredFailure(reason: string | null | undefined): boolean {
  return reason != null && OPERATIONAL_DEX_MEASURED_FAILURE_REASONS.has(reason);
}

export function materializeDexMeasuredQuoteProfile(
  entry: DexMeasuredQuoteEvidenceEntry,
): DexMeasuredExecutionProfile | null {
  if (entry.profile) return entry.profile;
  if (!entry.deferredProfileJson) return null;
  return DexMeasuredExecutionProfileSchema.parse(
    parsePersistedJson(entry.deferredProfileJson, "DEX measured deferred profile JSON"),
  );
}

/**
 * A historical quote row is reusable only when its target parses back to the same
 * identity and its terminal state is internally consistent: measured rows carry a
 * profile bound to the same target and quote generation, failed rows carry a reason.
 */
function isCoherentHistoricalQuoteRow(
  row: QuoteRow,
  target: DexMeasuredExecutionTarget,
  profile: DexMeasuredExecutionProfile | null,
): boolean {
  if (target.targetId !== row.target_id) return false;
  if (row.status === "measured") {
    return (
      profile != null &&
      row.failure_reason == null &&
      profile.targetId === row.target_id &&
      profile.targetGenerationId === row.target_generation_id &&
      profile.quoteGenerationId === row.generation_id
    );
  }
  return profile == null && Boolean(row.failure_reason?.trim());
}

function validateEvmMeasuredQuoteRow(
  row: SparseCurrentQuoteWithTargetRow,
  input: {
    label: string;
    quoteGenerationId: string;
    targetGenerationId: string;
    deferProfiles?: boolean;
  },
): {
  entry: Pick<DexMeasuredQuoteEvidenceEntry, "quotedTarget" | "status" | "failureReason" | "profile" | "deferredProfileJson">;
  omitted: boolean;
} {
  const quotedTarget = DexMeasuredExecutionTargetSchema.parse(
    parsePersistedJson(row.target_json, `${input.label} measured target JSON`),
  );
  if (quotedTarget.targetId !== row.target_id) {
    throw new Error(`${input.label} measured quote ${row.target_id} has a mismatched target row`);
  }
  const quoteGenerationId = row.quote_generation_id ?? row.generation_id ?? null;
  if (quoteGenerationId == null) {
    return {
      entry: {
        quotedTarget,
        status: "failed",
        failureReason: "budget-deferred",
        profile: null,
      },
      omitted: true,
    };
  }
  const profile = row.quote_profile_json
    ? DexMeasuredExecutionProfileSchema.parse(
        parsePersistedJson(row.quote_profile_json, `${input.label} measured profile JSON`),
      )
    : null;
  if (
    (row.status === "measured" &&
      (row.target_generation_id !== input.targetGenerationId ||
        profile == null ||
        row.failure_reason != null ||
        profile.targetId !== row.target_id ||
        profile.targetGenerationId !== input.targetGenerationId ||
        profile.quoteGenerationId !== input.quoteGenerationId)) ||
    (row.status === "failed" &&
      (row.target_generation_id !== input.targetGenerationId || profile != null || !row.failure_reason?.trim())) ||
    row.status == null
  ) {
    throw new Error(`${input.label} measured quote row ${row.target_id} has a torn terminal identity`);
  }
  return {
    entry: {
      quotedTarget,
      status: row.status,
      failureReason: row.failure_reason,
      profile: input.deferProfiles ? null : profile,
      ...(input.deferProfiles && row.quote_profile_json
        ? { deferredProfileJson: row.quote_profile_json }
        : {}),
    },
    omitted: false,
  };
}

interface CohortCoinMetadataRow {
  generation_id?: string;
  stablecoin_id: string;
  part: number;
  payload_bytes: number;
  record_count: number;
}

interface LegacyTargetRow {
  generation_id: string;
  target_id: string;
  target_json: string;
}

interface LegacyQuoteRow {
  generation_id: string;
  target_generation_id: string;
  target_id: string;
  stablecoin_id: string;
  adapter_profile_id: string;
  protocol: string;
  chain: string;
  pool_id: string;
  status: "measured" | "failed";
  failure_reason: string | null;
  quoted_at: number | null;
  block_number: number | null;
  quote_profile_json: string | null;
}

function packCoinsIntoBoundedBatches(
  coinIds: readonly string[],
  bytesByCoin: ReadonlyMap<string, number>,
  maxCoinsPerBatch: number,
  maxBytesPerBatch: number,
): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const coinId of coinIds) {
    const coinBytes = bytesByCoin.get(coinId) ?? 0;
    if (
      current.length > 0 &&
      (current.length >= maxCoinsPerBatch || currentBytes + coinBytes > maxBytesPerBatch)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(coinId);
    currentBytes += coinBytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function validateEvmMeasuredQuoteOutcome(input: {
  quotedTarget: DexMeasuredExecutionTarget;
  record: PersistedMeasuredQuoteCohortRecord | null;
  label: string;
  quoteGenerationId: string;
  targetGenerationId: string;
  deferProfiles?: boolean;
}): {
  entry: Pick<DexMeasuredQuoteEvidenceEntry, "quotedTarget" | "status" | "failureReason" | "profile" | "deferredProfileJson">;
  omitted: boolean;
} {
  const { quotedTarget, record } = input;
  if (record == null) {
    return {
      entry: {
        quotedTarget,
        status: "failed",
        failureReason: "budget-deferred",
        profile: null,
      },
      omitted: true,
    };
  }
  if (record.targetId !== quotedTarget.targetId) {
    throw new Error(`${input.label} measured quote ${record.targetId} has a mismatched target row`);
  }
  const profile = record.profile != null
    ? DexMeasuredExecutionProfileSchema.parse(record.profile)
    : null;
  if (
    (record.status === "measured" &&
      (record.targetGenerationId !== input.targetGenerationId ||
        profile == null ||
        record.failureReason != null ||
        profile.targetId !== record.targetId ||
        profile.targetGenerationId !== input.targetGenerationId ||
        profile.quoteGenerationId !== input.quoteGenerationId)) ||
    (record.status === "failed" &&
      (record.targetGenerationId !== input.targetGenerationId || profile != null || !record.failureReason?.trim()))
  ) {
    throw new Error(`${input.label} measured quote row ${record.targetId} has a torn terminal identity`);
  }
  const deferredProfileJson = input.deferProfiles && profile != null ? JSON.stringify(profile) : undefined;
  return {
    entry: {
      quotedTarget,
      status: record.status,
      failureReason: record.failureReason,
      profile: input.deferProfiles ? null : profile,
      ...(deferredProfileJson ? { deferredProfileJson } : {}),
    },
    omitted: false,
  };
}

async function loadCurrentEvmMeasuredQuoteEvidenceCohortAware(input: {
  db: D1Database;
  label: string;
  quoteGenerationId: string;
  targetGenerationId: string;
  publishedAt: number;
  quoteFormat: MeasuredExecutionStorageFormat;
  targetFormat: MeasuredExecutionStorageFormat;
  targetCount: number;
  persistedOutcomeCount: number;
  omittedBudgetDeferredCount: number;
  sparseTargetDigest: string | null;
  deferProfiles?: boolean;
  targetIds?: readonly string[];
  signal?: AbortSignal;
}): Promise<{
  quoteGenerationId: string;
  targetGenerationId: string;
  publishedAt: number;
  byTargetId: Map<string, Pick<DexMeasuredQuoteEvidenceEntry, "quotedTarget" | "status" | "failureReason" | "profile" | "deferredProfileJson">>;
}> {
  const bytesByCoin = new Map<string, number>();
  const targetCoinSet = new Set<string>();
  const targetPartsByCoin = new Map<string, MeasuredCohortPartRef[]>();
  const quotePartsByCoin = new Map<string, MeasuredCohortPartRef[]>();
  if (input.targetFormat === "cohort-json") {
    const metaResult = await runWithOverloadRetry(
      () =>
        input.db
          .prepare(
            `SELECT stablecoin_id, part, payload_bytes, record_count
             FROM dex_measured_execution_target_cohorts
             WHERE generation_id = ?
             ORDER BY stablecoin_id ASC, part ASC`,
          )
          .bind(input.targetGenerationId)
          .all<CohortCoinMetadataRow>(),
      3,
      input.signal,
    );
    const metaRows = metaResult.results ?? [];
    assertSequentialCohortParts(metaRows, `${input.label} measured target`);
    for (const row of metaRows) {
      targetCoinSet.add(row.stablecoin_id);
      bytesByCoin.set(row.stablecoin_id, (bytesByCoin.get(row.stablecoin_id) ?? 0) + row.payload_bytes);
      const partRef: MeasuredCohortPartRef = {
        generationId: input.targetGenerationId,
        stablecoinId: row.stablecoin_id,
        part: row.part,
        payloadBytes: row.payload_bytes,
      };
      const existing = targetPartsByCoin.get(row.stablecoin_id);
      if (existing) existing.push(partRef);
      else targetPartsByCoin.set(row.stablecoin_id, [partRef]);
    }
  } else {
    const metaResult = await runWithOverloadRetry(
      () =>
        input.db
          .prepare(
            `SELECT stablecoin_id, COUNT(*) AS record_count
             FROM dex_measured_execution_targets
             WHERE generation_id = ?
             GROUP BY stablecoin_id
             ORDER BY stablecoin_id ASC`,
          )
          .bind(input.targetGenerationId)
          .all<{ stablecoin_id: string; record_count: number }>(),
      3,
      input.signal,
    );
    for (const row of metaResult.results ?? []) {
      targetCoinSet.add(row.stablecoin_id);
      bytesByCoin.set(row.stablecoin_id, (bytesByCoin.get(row.stablecoin_id) ?? 0) + row.record_count * 1024);
    }
  }

  if (input.quoteFormat === "cohort-json") {
    const quoteMetaResult = await runWithOverloadRetry(
      () =>
        input.db
          .prepare(
            `SELECT stablecoin_id, part, payload_bytes, record_count
             FROM dex_measured_execution_quote_cohorts
             WHERE generation_id = ?
             ORDER BY stablecoin_id ASC, part ASC`,
          )
          .bind(input.quoteGenerationId)
          .all<CohortCoinMetadataRow>(),
      3,
      input.signal,
    );
    const quoteMetaRows = quoteMetaResult.results ?? [];
    assertSequentialCohortParts(quoteMetaRows, `${input.label} measured quote`);
    for (const row of quoteMetaRows) {
      if (!targetCoinSet.has(row.stablecoin_id)) {
        throw new Error(
          `Published ${input.label} measured quote generation ${input.quoteGenerationId} is incomplete`,
        );
      }
      bytesByCoin.set(row.stablecoin_id, (bytesByCoin.get(row.stablecoin_id) ?? 0) + row.payload_bytes);
      const partRef: MeasuredCohortPartRef = {
        generationId: input.quoteGenerationId,
        stablecoinId: row.stablecoin_id,
        part: row.part,
        payloadBytes: row.payload_bytes,
      };
      const existing = quotePartsByCoin.get(row.stablecoin_id);
      if (existing) existing.push(partRef);
      else quotePartsByCoin.set(row.stablecoin_id, [partRef]);
    }
  }

  const coinIds = [...targetCoinSet].sort(compareMeasuredKey);
  const coinBatches = packCoinsIntoBoundedBatches(
    coinIds,
    bytesByCoin,
    DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE,
    DEX_MEASURED_HISTORY_COHORT_BATCH_MAX_BYTES,
  );
  const selectedTargetSet = input.targetIds ? new Set(input.targetIds) : null;
  const allTargetIds: string[] = [];
  const seenTargetIds = new Set<string>();
  const rawByTargetId = new Map<
    string,
    Pick<DexMeasuredQuoteEvidenceEntry, "quotedTarget" | "status" | "failureReason" | "profile" | "deferredProfileJson">
  >();
  let persistedRowsSeen = 0;
  let omittedRowsSeen = 0;

  for (const coinBatch of coinBatches) {
    const batchTargets: DexMeasuredExecutionTarget[] = [];
    if (input.targetFormat === "cohort-json") {
      const batchTargetParts = coinBatch.flatMap((coinId) => targetPartsByCoin.get(coinId) ?? []);
      const targetPartBatches = packCohortPartsIntoByteBoundedBatches(batchTargetParts);
      const nextTargetPartByCoin = new Map<string, number>();
      for (const partBatch of targetPartBatches) {
        const cohortRows: Array<MeasuredCohortRow | undefined> = await fetchTargetCohortPartBatch(
          input.db,
          partBatch,
          input.signal,
        );
        if (cohortRows.length !== partBatch.length) {
          throw new Error(
            `Published ${input.label} measured quote generation ${input.quoteGenerationId} is incomplete`,
          );
        }
        assertSequentialCohortParts(
          cohortRows as MeasuredCohortRow[],
          `${input.label} measured target`,
          nextTargetPartByCoin,
        );
        for (let index = 0; index < cohortRows.length; index++) {
          const row = cohortRows[index];
          cohortRows[index] = undefined;
          if (!row) continue;
          for (const target of decodeTargetCohortRow(row, `${input.label} measured`)) {
            batchTargets.push(target);
          }
        }
        cohortRows.length = 0;
      }
    } else {
      const coinBatchJson = JSON.stringify(coinBatch);
      const targetRowResult = await runWithOverloadRetry(
        () =>
          input.db
            .prepare(
              `SELECT generation_id, target_id, target_json
               FROM dex_measured_execution_targets
               WHERE generation_id = ?
                 AND stablecoin_id IN (SELECT value FROM json_each(?))
               ORDER BY stablecoin_id ASC, target_id ASC`,
            )
            .bind(input.targetGenerationId, coinBatchJson)
            .all<LegacyTargetRow>(),
        3,
        input.signal,
      );
      for (const row of targetRowResult.results ?? []) {
        const parsed = DexMeasuredExecutionTargetSchema.parse(
          parsePersistedJson(row.target_json, `${input.label} measured target JSON`),
        );
        if (parsed.targetId !== row.target_id) {
          throw new Error(`${input.label} measured quote ${row.target_id} has a mismatched target row`);
        }
        batchTargets.push(parsed);
      }
    }

    for (const target of batchTargets) {
      if (seenTargetIds.has(target.targetId)) {
        throw new Error(
          `Published ${input.label} measured quote generation ${input.quoteGenerationId} is incomplete`,
        );
      }
      seenTargetIds.add(target.targetId);
      allTargetIds.push(target.targetId);
    }

    const neededTargets = selectedTargetSet
      ? batchTargets.filter((target) => selectedTargetSet.has(target.targetId))
      : batchTargets;
    if (neededTargets.length === 0) {
      batchTargets.length = 0;
      continue;
    }

    if (input.quoteFormat === "cohort-json") {
      const neededTargetById = new Map(neededTargets.map((target) => [target.targetId, target]));
      const neededCoins = [...new Set(neededTargets.map((target) => target.stablecoinId))].sort(compareMeasuredKey);
      const batchQuoteParts = neededCoins.flatMap((coinId) => quotePartsByCoin.get(coinId) ?? []);
      const quotePartBatches = packCohortPartsIntoByteBoundedBatches(batchQuoteParts);
      const nextQuotePartByCoin = new Map<string, number>();
      const seenQuoteTargetIds = new Set<string>();
      for (const partBatch of quotePartBatches) {
        const quoteRows: Array<MeasuredCohortRow | undefined> = await fetchQuoteCohortPartBatch(
          input.db,
          partBatch,
          input.signal,
        );
        if (quoteRows.length !== partBatch.length) {
          throw new Error(
            `Published ${input.label} measured quote generation ${input.quoteGenerationId} is incomplete`,
          );
        }
        assertSequentialCohortParts(
          quoteRows as MeasuredCohortRow[],
          `${input.label} measured quote`,
          nextQuotePartByCoin,
        );
        for (let index = 0; index < quoteRows.length; index++) {
          const row = quoteRows[index];
          quoteRows[index] = undefined;
          if (!row) continue;
          for (const record of decodeQuoteCohortRow(row, `${input.label} measured`)) {
            if (seenQuoteTargetIds.has(record.targetId)) {
              throw new Error(
                `Published ${input.label} measured quote generation ${input.quoteGenerationId} is incomplete`,
              );
            }
            seenQuoteTargetIds.add(record.targetId);
            const target = neededTargetById.get(record.targetId);
            if (!target) continue;
            const validated = validateEvmMeasuredQuoteOutcome({
              quotedTarget: target,
              record,
              label: input.label,
              quoteGenerationId: input.quoteGenerationId,
              targetGenerationId: input.targetGenerationId,
              deferProfiles: input.deferProfiles,
            });
            persistedRowsSeen++;
            rawByTargetId.set(target.targetId, validated.entry);
          }
        }
        quoteRows.length = 0;
      }
      for (const target of neededTargets) {
        if (rawByTargetId.has(target.targetId)) continue;
        const validated = validateEvmMeasuredQuoteOutcome({
          quotedTarget: target,
          record: null,
          label: input.label,
          quoteGenerationId: input.quoteGenerationId,
          targetGenerationId: input.targetGenerationId,
          deferProfiles: input.deferProfiles,
        });
        omittedRowsSeen++;
        rawByTargetId.set(target.targetId, validated.entry);
      }
    } else {
      const quotesByTargetId = new Map<string, PersistedMeasuredQuoteCohortRecord>();
      const neededTargetIds = neededTargets.map((target) => target.targetId);
      for (let offset = 0; offset < neededTargetIds.length; offset += DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE) {
        const targetIdBatch = neededTargetIds.slice(offset, offset + DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE);
        const quoteRowResult = await runWithOverloadRetry(
          () =>
            input.db
              .prepare(
                `SELECT generation_id, target_generation_id, target_id, stablecoin_id, adapter_profile_id,
                        protocol, chain, pool_id, status, failure_reason, quoted_at, block_number, quote_profile_json
                 FROM dex_measured_execution_quotes
                 WHERE generation_id = ?
                   AND target_id IN (SELECT value FROM json_each(?))
                 ORDER BY target_id ASC`,
              )
              .bind(input.quoteGenerationId, JSON.stringify(targetIdBatch))
              .all<LegacyQuoteRow>(),
          3,
          input.signal,
        );
        for (const row of quoteRowResult.results ?? []) {
          const parsedProfile = row.quote_profile_json
            ? (parsePersistedJson(
                row.quote_profile_json,
                `${input.label} measured profile JSON`,
              ) as DexMeasuredExecutionProfile)
            : null;
          quotesByTargetId.set(row.target_id, {
            targetGenerationId: row.target_generation_id,
            targetId: row.target_id,
            stablecoinId: row.stablecoin_id,
            adapterProfileId: row.adapter_profile_id,
            protocol: row.protocol,
            chain: row.chain,
            poolId: row.pool_id,
            status: row.status,
            failureReason: row.failure_reason,
            quotedAt: row.quoted_at,
            blockNumber: row.block_number,
            profile: parsedProfile,
            rawPayload: null,
          });
        }
      }
      for (const target of neededTargets) {
        const record = quotesByTargetId.get(target.targetId) ?? null;
        const validated = validateEvmMeasuredQuoteOutcome({
          quotedTarget: target,
          record,
          label: input.label,
          quoteGenerationId: input.quoteGenerationId,
          targetGenerationId: input.targetGenerationId,
          deferProfiles: input.deferProfiles,
        });
        if (validated.omitted) omittedRowsSeen++;
        else persistedRowsSeen++;
        rawByTargetId.set(target.targetId, validated.entry);
      }
      quotesByTargetId.clear();
    }

    batchTargets.length = 0;
  }

  const allTargetIdsSha256 = await hashMeasuredTargetIds(allTargetIds);
  if (selectedTargetSet != null) {
    const selectedAvailableCount = [...selectedTargetSet].filter((id) => seenTargetIds.has(id)).length;
    if (
      allTargetIds.length !== input.targetCount ||
      rawByTargetId.size !== selectedAvailableCount ||
      (input.sparseTargetDigest != null && input.sparseTargetDigest !== allTargetIdsSha256)
    ) {
      throw new Error(`Published ${input.label} measured quote generation ${input.quoteGenerationId} is incomplete`);
    }
  } else if (
    rawByTargetId.size !== input.targetCount ||
    persistedRowsSeen !== input.persistedOutcomeCount ||
    omittedRowsSeen !== input.omittedBudgetDeferredCount ||
    (input.sparseTargetDigest != null && input.sparseTargetDigest !== allTargetIdsSha256)
  ) {
    throw new Error(`Published ${input.label} measured quote generation ${input.quoteGenerationId} is incomplete`);
  }

  const byTargetId = new Map<
    string,
    Pick<DexMeasuredQuoteEvidenceEntry, "quotedTarget" | "status" | "failureReason" | "profile" | "deferredProfileJson">
  >();
  for (const targetId of [...rawByTargetId.keys()].sort(compareMeasuredKey)) {
    byTargetId.set(targetId, rawByTargetId.get(targetId)!);
  }
  return {
    quoteGenerationId: input.quoteGenerationId,
    targetGenerationId: input.targetGenerationId,
    publishedAt: input.publishedAt,
    byTargetId,
  };
}

async function loadCurrentEvmMeasuredQuoteEvidence(input: {
  db: D1Database;
  quoteSurface: string;
  targetSurface: string;
  label: string;
  deferProfiles?: boolean;
  targetIds?: readonly string[];
  publishedAtCeilingSec?: number;
  signal?: AbortSignal;
}): Promise<{
  quoteGenerationId: string;
  targetGenerationId: string;
  publishedAt: number;
  byTargetId: Map<string, Pick<DexMeasuredQuoteEvidenceEntry, "quotedTarget" | "status" | "failureReason" | "profile" | "deferredProfileJson">>;
} | null> {
  const generation = input.publishedAtCeilingSec === undefined
    ? await latestPublishedGeneration(input.db, input.quoteSurface, input.signal)
    : await latestPublishedGenerationAtOrBefore(
        input.db,
        input.quoteSurface,
        input.publishedAtCeilingSec,
        input.signal,
      );
  if (!generation) return null;
  const quoteFormat = resolveMeasuredExecutionStorageFormat(
    generation,
    `${input.label} measured quote generation ${generation.generation_id}`,
  );
  let rowCount: number;
  let summaryMinTargetGenerationId: string | null = null;
  let summaryMaxTargetGenerationId: string | null = null;
  if (quoteFormat === "cohort-json") {
    const summary = await runWithOverloadRetry(
      () =>
        input.db
          .prepare(
            `SELECT COALESCE(SUM(record_count), 0) AS row_count
             FROM dex_measured_execution_quote_cohorts
             WHERE generation_id = ?`,
          )
          .bind(generation.generation_id)
          .first<{ row_count: number }>(),
      3,
      input.signal,
    );
    rowCount = Number(summary?.row_count ?? -1);
  } else {
    const summary = await runWithOverloadRetry(
      () =>
        input.db
          .prepare(
            `SELECT COUNT(*) AS row_count,
                    MIN(target_generation_id) AS min_target_generation_id,
                    MAX(target_generation_id) AS max_target_generation_id
             FROM dex_measured_execution_quotes
             WHERE generation_id = ?`,
          )
          .bind(generation.generation_id)
          .first<QuoteGenerationSummaryRow>(),
      3,
      input.signal,
    );
    rowCount = Number(summary?.row_count ?? -1);
    summaryMinTargetGenerationId = summary?.min_target_generation_id ?? null;
    summaryMaxTargetGenerationId = summary?.max_target_generation_id ?? null;
  }
  if (
    rowCount < 0 ||
    (generation.expected_rows != null && generation.expected_rows !== rowCount) ||
    (generation.published_rows != null && generation.published_rows !== rowCount)
  ) {
    throw new Error(`Published ${input.label} measured quote generation ${generation.generation_id} is incomplete`);
  }
  const dependency = generation.dependency_snapshot_json
    ? (parsePersistedJson(
        generation.dependency_snapshot_json,
        `${input.label} measured dependency JSON`,
      ) as MeasuredQuoteGenerationDependency)
    : {};
  const targetGenerationId = quoteFormat === "cohort-json"
    ? dependency.targetGenerationId
    : summaryMinTargetGenerationId ?? dependency.targetGenerationId;
  if (
    !targetGenerationId ||
    (quoteFormat === "row" && rowCount > 0 && summaryMinTargetGenerationId !== summaryMaxTargetGenerationId) ||
    (quoteFormat === "row" && rowCount > 0 && summaryMinTargetGenerationId !== targetGenerationId) ||
    dependency.targetGenerationId !== targetGenerationId
  ) {
    throw new Error(
      `Published ${input.label} measured quote generation ${generation.generation_id} has a torn target dependency`,
    );
  }
  const targetGeneration = await runWithOverloadRetry(
    () =>
      input.db
        .prepare(
          `SELECT generation_id, state, started_at, published_at, expected_rows, published_rows,
                  dependency_snapshot_json, validation_summary_json
           FROM surface_publication_generations
           WHERE surface = ? AND generation_id = ? AND state IN ('published', 'superseded')`,
        )
        .bind(input.targetSurface, targetGenerationId)
        .first<SurfaceGenerationRow>(),
    3,
    input.signal,
  );
  if (!targetGeneration) {
    throw new Error(`${input.label} measured target generation ${targetGenerationId} was not published`);
  }
  const targetFormat = resolveMeasuredExecutionStorageFormat(
    targetGeneration,
    `${input.label} measured target generation ${targetGenerationId}`,
  );
  const targetCount = dependency.targetCount ?? targetGeneration.expected_rows ?? rowCount;
  const persistedOutcomeCount = dependency.persistedOutcomeCount ?? rowCount;
  const omittedBudgetDeferredCount = dependency.omittedBudgetDeferredCount ?? 0;
  const sparseTargetDigest = dependency.targetIdsSha256?.trim().toLowerCase() ?? null;
  if (
    !Number.isInteger(targetCount) || targetCount <= 0 ||
    !Number.isInteger(persistedOutcomeCount) || persistedOutcomeCount < 0 ||
    !Number.isInteger(omittedBudgetDeferredCount) || omittedBudgetDeferredCount < 0 ||
    persistedOutcomeCount !== rowCount ||
    persistedOutcomeCount + omittedBudgetDeferredCount !== targetCount ||
    (omittedBudgetDeferredCount > 0 && !/^[0-9a-f]{64}$/.test(sparseTargetDigest ?? "")) ||
    (targetGeneration.expected_rows != null && targetGeneration.expected_rows !== targetCount) ||
    (targetGeneration.published_rows != null && targetGeneration.published_rows !== targetCount)
  ) {
    throw new Error(`${input.label} measured quote generation ${generation.generation_id} has incomplete targets`);
  }

  if (quoteFormat === "cohort-json" || targetFormat === "cohort-json") {
    return loadCurrentEvmMeasuredQuoteEvidenceCohortAware({
      db: input.db,
      label: input.label,
      quoteGenerationId: generation.generation_id,
      targetGenerationId,
      publishedAt: generation.published_at ?? generation.started_at,
      quoteFormat,
      targetFormat,
      targetCount,
      persistedOutcomeCount,
      omittedBudgetDeferredCount,
      sparseTargetDigest,
      deferProfiles: input.deferProfiles,
      targetIds: input.targetIds,
      signal: input.signal,
    });
  }

  const byTargetId = new Map<string, Pick<DexMeasuredQuoteEvidenceEntry, "quotedTarget" | "status" | "failureReason" | "profile" | "deferredProfileJson">>();
  if (input.targetIds) {
    const allTargetResult = await runWithOverloadRetry(
      () =>
        input.db
          .prepare(
            `SELECT target_id
             FROM dex_measured_execution_targets
             WHERE generation_id = ?
             ORDER BY target_id`,
          )
          .bind(targetGenerationId)
          .all<{ target_id: string }>(),
      3,
      input.signal,
    );
    const allTargetIds = (allTargetResult.results ?? []).map((row) => row.target_id);
    const allTargetIdsSha256 = await hashMeasuredTargetIds(allTargetIds);
    if (
      allTargetIds.length !== targetCount ||
      (sparseTargetDigest != null && sparseTargetDigest !== allTargetIdsSha256)
    ) {
      throw new Error(`Published ${input.label} measured quote generation ${generation.generation_id} is incomplete`);
    }

    const available = new Set(allTargetIds);
    const selectedTargetIds = [...new Set(input.targetIds)].filter((targetId) => available.has(targetId));
    for (let offset = 0; offset < selectedTargetIds.length; offset += DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE) {
      const targetIdBatch = selectedTargetIds.slice(offset, offset + DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE);
      const selectedResult: { results?: SparseCurrentQuoteWithTargetRow[] } = await runWithOverloadRetry(
        () =>
          input.db
            .prepare(
              `/* JOIN dex_measured_execution_targets: selected score-facing evidence scan */
               SELECT t.target_id, t.target_json,
                      q.generation_id AS quote_generation_id, q.target_generation_id,
                      q.status, q.failure_reason, q.quote_profile_json
               FROM dex_measured_execution_targets t
               LEFT JOIN dex_measured_execution_quotes q
                 ON q.generation_id = ?
                AND q.target_generation_id = t.generation_id
                AND q.target_id = t.target_id
               WHERE t.generation_id = ?
                 AND t.target_id IN (SELECT value FROM json_each(?))
               ORDER BY t.target_id`,
            )
            .bind(generation.generation_id, targetGenerationId, JSON.stringify(targetIdBatch))
            .all<SparseCurrentQuoteWithTargetRow>(),
        3,
        input.signal,
      );
      for (const row of selectedResult.results ?? []) {
        const validated = validateEvmMeasuredQuoteRow(row, {
          label: input.label,
          quoteGenerationId: generation.generation_id,
          targetGenerationId,
          deferProfiles: input.deferProfiles,
        });
        byTargetId.set(row.target_id, validated.entry);
      }
    }
    if (byTargetId.size !== selectedTargetIds.length) {
      throw new Error(`Published ${input.label} measured quote generation ${generation.generation_id} is incomplete`);
    }
    return {
      quoteGenerationId: generation.generation_id,
      targetGenerationId,
      publishedAt: generation.published_at ?? generation.started_at,
      byTargetId,
    };
  }
  const targetIds: string[] = [];
  let persistedRowsSeen = 0;
  let omittedRowsSeen = 0;
  let afterTargetId = "";
  while (byTargetId.size < targetCount) {
    const pageResult = await runWithOverloadRetry(
      () =>
        input.db
          .prepare(
            `/* JOIN dex_measured_execution_targets: sparse target-first evidence scan */
             SELECT t.target_id, t.target_json,
                    q.generation_id AS quote_generation_id, q.target_generation_id,
                    q.status, q.failure_reason, q.quote_profile_json
             FROM dex_measured_execution_targets t
             LEFT JOIN dex_measured_execution_quotes q
               ON q.generation_id = ?
              AND q.target_generation_id = t.generation_id
              AND q.target_id = t.target_id
             WHERE t.generation_id = ? AND t.target_id > ?
             ORDER BY t.target_id
             LIMIT ?`,
          )
          .bind(
            generation.generation_id,
            targetGenerationId,
            afterTargetId,
            DEX_MEASURED_CURRENT_EVIDENCE_PAGE_SIZE,
          )
          .all<SparseCurrentQuoteWithTargetRow>(),
      3,
      input.signal,
    );
    const page: Array<SparseCurrentQuoteWithTargetRow | undefined> = pageResult.results ?? [];
    if (page.length === 0) break;
    for (let rowIndex = 0; rowIndex < page.length; rowIndex++) {
      const row = page[rowIndex];
      page[rowIndex] = undefined;
      if (!row) continue;
      if (row.target_id <= afterTargetId || byTargetId.has(row.target_id)) {
        throw new Error(`${input.label} measured quote evidence pagination did not advance`);
      }
      targetIds.push(row.target_id);
      const validated = validateEvmMeasuredQuoteRow(row, {
        label: input.label,
        quoteGenerationId: generation.generation_id,
        targetGenerationId,
        deferProfiles: input.deferProfiles,
      });
      if (validated.omitted) omittedRowsSeen++;
      else persistedRowsSeen++;
      byTargetId.set(row.target_id, validated.entry);
      afterTargetId = row.target_id;
    }
    page.length = 0;
  }
  const targetIdsSha256 = await hashMeasuredTargetIds(targetIds);
  if (
    byTargetId.size !== targetCount ||
    persistedRowsSeen !== persistedOutcomeCount ||
    omittedRowsSeen !== omittedBudgetDeferredCount ||
    (sparseTargetDigest != null && sparseTargetDigest !== targetIdsSha256)
  ) {
    throw new Error(`Published ${input.label} measured quote generation ${generation.generation_id} is incomplete`);
  }
  return {
    quoteGenerationId: generation.generation_id,
    targetGenerationId,
    publishedAt: generation.published_at ?? generation.started_at,
    byTargetId,
  };
}

/**
 * Newest measured quote evidence a consumer may read.
 *
 * `assessmentAtSec` ages original source clocks and producer-cycle history.
 * `publishedAtCeilingSec` independently limits which published cohort is read;
 * neither the selected cohort's publication nor a later read renews source age.
 */
export async function loadLatestPublishedDexMeasuredQuoteEvidence(
  db: D1Database,
  assessmentAtSec: number,
  signal?: AbortSignal,
  options: {
    deferProfiles?: boolean;
    targetIds?: readonly string[];
    publishedAtCeilingSec?: number;
    getClosedSessionStartSec?: (target: DexMeasuredExecutionTarget) => number | null;
  } = {},
): Promise<LoadedDexMeasuredQuoteEvidence | null> {
  const currentEvidence = await loadCurrentEvmMeasuredQuoteEvidence({
    db,
    quoteSurface: DEX_MEASURED_QUOTE_SURFACE,
    targetSurface: DEX_MEASURED_TARGET_SURFACE,
    label: "DEX",
    deferProfiles: options.deferProfiles,
    targetIds: options.targetIds,
    ...(options.publishedAtCeilingSec === undefined
      ? {}
      : { publishedAtCeilingSec: options.publishedAtCeilingSec }),
    signal,
  });
  if (!currentEvidence) return null;
  const {
    quoteGenerationId,
    targetGenerationId,
    publishedAt: latestPublishedAt,
  } = currentEvidence;
  const byTargetId = new Map<string, DexMeasuredQuoteEvidenceEntry>();
  const historyCyclesByTargetId = new Map<string, DexMeasuredExecutionHistoryCycle[]>();
  const currentProfileJsonByTargetId = new Map<string, string>();
  const historyFinalizedTargetIds = new Set<string>();
  type PoolRecency = { publishedAt: number; current: boolean; generationId: string };
  const isStrictlyNewer = (left: PoolRecency, right: PoolRecency) =>
    left.publishedAt !== right.publishedAt
      ? left.publishedAt > right.publishedAt
      : left.current !== right.current
        ? left.current
        : left.generationId > right.generationId;
  const newestMeasuredByPool = new Map<string, PoolRecency>();
  const newestDeterministicFailureByPool = new Map<
    string,
    PoolRecency & { stablecoinId: string; poolKey: string; reason: string }
  >();
  const recordMeasuredRecency = (target: DexMeasuredExecutionTarget, recency: PoolRecency) => {
    const scopedKey = `${target.stablecoinId}:${canonicalExitRouteScopedKey(target.chain, target.poolId)}`;
    const prior = newestMeasuredByPool.get(scopedKey);
    if (!prior || isStrictlyNewer(recency, prior)) newestMeasuredByPool.set(scopedKey, recency);
  };
  for (const [targetId, current] of currentEvidence.byTargetId) {
    const entry = {
      ...current,
      quoteGenerationId,
      targetGenerationId,
      resolution: "latest",
      latestFailureReason: current.failureReason,
    } as const;
    byTargetId.set(targetId, entry);
    if (current.status === "measured") {
      recordMeasuredRecency(current.quotedTarget, {
        publishedAt: latestPublishedAt,
        current: true,
        generationId: quoteGenerationId,
      });
    }
    if (current.deferredProfileJson) {
      currentProfileJsonByTargetId.set(targetId, current.deferredProfileJson);
    }
    historyCyclesByTargetId.set(targetId, [
      {
        generationId: quoteGenerationId,
        publishedAt: latestPublishedAt,
        targetCapturedAt: current.quotedTarget.capturedAt,
        status: current.status,
        operationalFailure:
          current.status === "failed" && isOperationalDexMeasuredFailure(current.failureReason),
        profile: current.profile && hasQuotedCurveFiatMarketValuation(current.quotedTarget, current.profile)
          ? current.profile : null,
      },
    ]);
  }
  currentEvidence.byTargetId.clear();
  const populateCurrentHistoryProfile = (targetId: string) => {
    const profileJson = currentProfileJsonByTargetId.get(targetId);
    if (!profileJson) return;
    const cycles = historyCyclesByTargetId.get(targetId);
    const currentCycle = cycles?.find((cycle) => cycle.generationId === quoteGenerationId);
    const current = byTargetId.get(targetId);
    if (currentCycle?.status === "measured" && currentCycle.profile === null && current) {
      const profile = DexMeasuredExecutionProfileSchema.parse(
        parsePersistedJson(profileJson, "DEX measured deferred history profile JSON"),
      );
      if (hasQuotedCurveFiatMarketValuation(current.quotedTarget, profile)) currentCycle.profile = profile;
    }
    currentProfileJsonByTargetId.delete(targetId);
  };

  const recordHistoryCycle = (targetId: string, cycle: DexMeasuredExecutionHistoryCycle) => {
    const cycles = historyCyclesByTargetId.get(targetId) ?? [];
    cycles.push(cycle);
    historyCyclesByTargetId.set(targetId, cycles);
  };
  const recordIntegrityBarrier = (
    targetId: string,
    generationId: string,
    publishedAt: number,
    lkgBlockedTargetIds: Set<string>,
  ) => {
    recordHistoryCycle(targetId, {
      generationId,
      publishedAt,
      status: "failed",
      operationalFailure: false,
      profile: null,
    });
    lkgBlockedTargetIds.add(targetId);
  };
  const applyHistoricalQuoteObservation = (
    obs: {
      generationId: string;
      targetGenerationId: string;
      targetId: string;
      status: "measured" | "failed";
      failureReason: string | null;
      quotePublishedAt: number;
      quotedTarget: DexMeasuredExecutionTarget | null;
      profile: DexMeasuredExecutionProfile | null;
      deferredProfileJson?: string | null;
      coherent: boolean;
    },
    lkgBlockedTargetIds: Set<string>,
  ) => {
    const currentTarget = byTargetId.get(obs.targetId)?.quotedTarget;
    if (
      currentTarget &&
      assessmentAtSec - obs.quotePublishedAt > getDexMeasuredHistoryFreshnessSec()
    ) {
      return;
    }
    if (obs.quotedTarget === null || !obs.coherent) {
      recordIntegrityBarrier(obs.targetId, obs.generationId, obs.quotePublishedAt, lkgBlockedTargetIds);
      return;
    }
    const { quotedTarget, profile } = obs;
    const admittedProfile = profile && hasQuotedCurveFiatMarketValuation(quotedTarget, profile) ? profile : null;
    recordHistoryCycle(obs.targetId, {
      generationId: obs.generationId,
      publishedAt: obs.quotePublishedAt,
      targetCapturedAt: quotedTarget.capturedAt,
      status: obs.status,
      operationalFailure: obs.status === "failed" && isOperationalDexMeasuredFailure(obs.failureReason),
      profile: admittedProfile,
    });
    if (obs.status === "measured" && admittedProfile !== null) {
      recordMeasuredRecency(quotedTarget, {
        publishedAt: obs.quotePublishedAt,
        current: false,
        generationId: obs.generationId,
      });
    }
    if (obs.status === "failed" && !isOperationalDexMeasuredFailure(obs.failureReason)) {
      lkgBlockedTargetIds.add(obs.targetId);
      if (
        obs.quotePublishedAt <= assessmentAtSec &&
        assessmentAtSec - obs.quotePublishedAt <= getDexMeasuredHistoryFreshnessSec()
      ) {
        const poolKey = canonicalExitRouteScopedKey(quotedTarget.chain, quotedTarget.poolId);
        const scopedKey = `${quotedTarget.stablecoinId}:${poolKey}`;
        const recency: PoolRecency = {
          publishedAt: obs.quotePublishedAt,
          current: false,
          generationId: obs.generationId,
        };
        const prior = newestDeterministicFailureByPool.get(scopedKey);
        if (!prior || isStrictlyNewer(recency, prior)) {
          newestDeterministicFailureByPool.set(scopedKey, {
            ...recency,
            stablecoinId: quotedTarget.stablecoinId,
            poolKey,
            reason: obs.failureReason?.trim() || "quote-failed",
          });
        }
      }
    }

    const latest = byTargetId.get(obs.targetId);
    if (
      obs.status !== "measured" ||
      admittedProfile === null ||
      (getCurveFiatMarketAssetId(quotedTarget) != null &&
        (assessmentAtSec - admittedProfile.quotedAt > getDexMeasuredHistoryFreshnessSec() ||
          admittedProfile.quotedAt > assessmentAtSec + 60)) ||
      lkgBlockedTargetIds.has(obs.targetId) ||
      latest?.resolution === "last-known-good" ||
      (latest != null && (latest.status === "measured" || !isOperationalDexMeasuredFailure(latest.failureReason)))
    ) {
      return;
    }
    const deferredProfileJson = options.deferProfiles
      ? (obs.deferredProfileJson ?? JSON.stringify(admittedProfile))
      : undefined;
    byTargetId.set(obs.targetId, {
      quotedTarget,
      status: "measured",
      failureReason: null,
      profile: options.deferProfiles ? null : admittedProfile,
      ...(deferredProfileJson ? { deferredProfileJson } : {}),
      quoteGenerationId: obs.generationId,
      targetGenerationId: obs.targetGenerationId,
      resolution: "last-known-good",
      latestFailureReason: latest?.failureReason ?? "quote-missing",
    });
  };
  const finalizeHistoryTarget = (targetId: string) => {
    populateCurrentHistoryProfile(targetId);
    const entry = byTargetId.get(targetId);
    const profile = entry ? materializeDexMeasuredQuoteProfile(entry) : null;
    if (entry?.status === "measured" && profile !== null) {
      const closedSessionStartSec = options.getClosedSessionStartSec?.(entry.quotedTarget) ?? null;
      const observationHistory = summarizeDexMeasuredExecutionHistory({
        cycles: historyCyclesByTargetId.get(targetId) ?? [],
        nowSec: assessmentAtSec,
        freshnessMaxSec: getDexMeasuredHistoryFreshnessSec(),
        ...(closedSessionStartSec != null ? { minTargetCapturedAtSec: closedSessionStartSec } : {}),
      });
      if (observationHistory) {
        byTargetId.set(targetId, { ...entry, observationHistory });
      }
    }
    historyCyclesByTargetId.delete(targetId);
    historyFinalizedTargetIds.add(targetId);
  };

  // Operational misses leave older eligible quotes at their original source clocks.
  // Reuse the newest still-fresh measured row for that exact target identity;
  // consumer validation below retains the original quote clock and snapshot.
  try {
    const historyGenerations = await loadSupersededQuoteGenerations({
      db,
      quoteSurface: DEX_MEASURED_QUOTE_SURFACE,
      publishedAtFloor: assessmentAtSec - DEX_MEASURED_HISTORY_LOOKBACK_MAX_SEC,
      ...(options.publishedAtCeilingSec === undefined
        ? {}
        : { publishedAtCeiling: options.publishedAtCeilingSec }),
      signal,
    });
    if (historyGenerations.length > 0) {
      const distinctTargetGenIds = [
        ...new Set(
          historyGenerations
            .map((gen) => gen.targetGenerationId)
            .filter((id): id is string => id != null && id.length > 0),
        ),
      ];
      const targetFormatByGenId = new Map<string, MeasuredExecutionStorageFormat>();
      const checkedTargetGenIds = new Set<string>();
      const loadHistoricalTargetFormats = async (genIds: readonly string[]) => {
        const unchecked = genIds.filter((id) => !checkedTargetGenIds.has(id));
        if (unchecked.length === 0) return;
        for (const id of unchecked) checkedTargetGenIds.add(id);
        const targetGenRows = await runWithOverloadRetry(
          () =>
            db
              .prepare(
                `SELECT generation_id, dependency_snapshot_json, validation_summary_json
                 FROM surface_publication_generations
                 WHERE surface = ? AND generation_id IN (SELECT value FROM json_each(?))`,
              )
              .bind(DEX_MEASURED_TARGET_SURFACE, JSON.stringify(unchecked))
              .all<Pick<SurfaceGenerationRow, "generation_id" | "dependency_snapshot_json" | "validation_summary_json">>(),
          3,
          signal,
        );
        for (const row of targetGenRows.results ?? []) {
          try {
            targetFormatByGenId.set(
              row.generation_id,
              resolveMeasuredExecutionStorageFormat(row, `historical target generation ${row.generation_id}`),
            );
          } catch {
            // Unreadable format metadata will leave target lookups missing (fail closed).
          }
        }
      };
      await loadHistoricalTargetFormats(distinctTargetGenIds);
      const allRowHistory =
        historyGenerations.every((gen) => gen.storageFormat === "row") &&
        distinctTargetGenIds.every((id) => targetFormatByGenId.get(id) === "row");

      if (allRowHistory) {
        const historyGenerationIdsJson = JSON.stringify(historyGenerations.map((gen) => gen.generationId));
        const historicalTargetResult = await runWithOverloadRetry(
          () =>
            db
              .prepare(
                `SELECT DISTINCT target_id
           FROM dex_measured_execution_quotes
           WHERE generation_id IN (SELECT value FROM json_each(?))
           ORDER BY target_id`,
              )
              .bind(historyGenerationIdsJson)
              .all<{ target_id: string }>(),
          3,
          signal,
        );
        const historicalTargetIds = (historicalTargetResult.results ?? [])
          .map((row) => row.target_id)
          .filter((targetId) => options.targetIds == null || byTargetId.has(targetId));
        for (let offset = 0; offset < historicalTargetIds.length; offset += DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE) {
          const targetIdBatch = historicalTargetIds.slice(offset, offset + DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE);
          const lkgBlockedTargetIds = new Set<string>();
          const historicalResult = await runWithOverloadRetry(
            () =>
              db
                .prepare(
                  `SELECT q.generation_id, q.target_generation_id, q.target_id, q.status, q.failure_reason,
                    q.quote_profile_json, g.published_at AS quote_published_at, t.target_json
             FROM dex_measured_execution_quotes q
             JOIN surface_publication_generations g ON g.surface = ? AND g.generation_id = q.generation_id
             JOIN dex_measured_execution_targets t
               ON t.generation_id = q.target_generation_id AND t.target_id = q.target_id
             WHERE q.generation_id IN (SELECT value FROM json_each(?))
               AND q.target_id IN (SELECT value FROM json_each(?))
             ORDER BY q.target_id, g.published_at DESC, q.generation_id DESC`,
                )
                .bind(
                  DEX_MEASURED_QUOTE_SURFACE,
                  historyGenerationIdsJson,
                  JSON.stringify(targetIdBatch),
                )
                .all<HistoricalQuoteRow>(),
            3,
            signal,
          );
          const historicalRows: Array<HistoricalQuoteRow | undefined> = historicalResult.results ?? [];
          for (let rowIndex = 0; rowIndex < historicalRows.length; rowIndex++) {
            const row = historicalRows[rowIndex];
            historicalRows[rowIndex] = undefined;
            if (!row) continue;
            const targetJson = parseJson(row.target_json, { onFailure: () => undefined });
            const profileJson = row.quote_profile_json
              ? parseJson(row.quote_profile_json, { onFailure: () => undefined })
              : null;
            if (!targetJson.ok || (row.quote_profile_json != null && !profileJson?.ok)) {
              applyHistoricalQuoteObservation({
                generationId: row.generation_id,
                targetGenerationId: row.target_generation_id,
                targetId: row.target_id,
                status: row.status,
                failureReason: row.failure_reason,
                quotePublishedAt: row.quote_published_at,
                quotedTarget: null,
                profile: null,
                coherent: false,
              }, lkgBlockedTargetIds);
              continue;
            }
            const targetResult = DexMeasuredExecutionTargetSchema.safeParse(targetJson.value);
            const profileResult = profileJson?.ok
              ? DexMeasuredExecutionProfileSchema.safeParse(profileJson.value)
              : null;
            const quotedTarget = targetResult.success ? targetResult.data : null;
            const profile = profileResult?.success ? profileResult.data : null;
            const coherent = quotedTarget !== null && isCoherentHistoricalQuoteRow(row, quotedTarget, profile);
            applyHistoricalQuoteObservation({
              generationId: row.generation_id,
              targetGenerationId: row.target_generation_id,
              targetId: row.target_id,
              status: row.status,
              failureReason: row.failure_reason,
              quotePublishedAt: row.quote_published_at,
              quotedTarget,
              profile,
              deferredProfileJson: row.quote_profile_json,
              coherent,
            }, lkgBlockedTargetIds);
          }
          historicalRows.length = 0;
          for (const targetId of targetIdBatch) finalizeHistoryTarget(targetId);
        }
      } else {
        // Cohort-json and mixed (row + cohort-json) history lookback.
        // Never loads a whole generation's payload JSON at once: streams by
        // byte-bounded coin batches and byte-bounded generation sub-batches.
        const allowedCoins = options.targetIds != null
          ? new Set([...byTargetId.values()].map((entry) => entry.quotedTarget.stablecoinId))
          : null;
        const cohortHistoryGens = historyGenerations.filter((gen) => gen.storageFormat === "cohort-json");
        const rowHistoryGens = historyGenerations.filter((gen) => gen.storageFormat === "row");

        const cohortBytesByCoin = new Map<string, number>();
        const quotePartsByGenAndCoin = new Map<string, MeasuredCohortPartRef[]>();
        const gensByCoin = new Map<string, Set<string>>();
        const rowTargetIdsByGenAndCoin = new Map<string, string[]>();
        const rowTargetGenIdsByCoin = new Map<string, Set<string>>();
        const discoveredCoins = new Set<string>();
        const addGenForCoin = (coinId: string, generationId: string) => {
          if (allowedCoins !== null && !allowedCoins.has(coinId)) return;
          discoveredCoins.add(coinId);
          let set = gensByCoin.get(coinId);
          if (!set) {
            set = new Set<string>();
            gensByCoin.set(coinId, set);
          }
          set.add(generationId);
        };

        if (cohortHistoryGens.length > 0) {
          const cohortMetaResult = await runWithOverloadRetry(
            () =>
              db
                .prepare(
                  `SELECT generation_id, stablecoin_id, part, payload_bytes, record_count
                   FROM dex_measured_execution_quote_cohorts
                   WHERE generation_id IN (SELECT value FROM json_each(?))
                   ORDER BY stablecoin_id ASC, generation_id ASC, part ASC`,
                )
                .bind(JSON.stringify(cohortHistoryGens.map((gen) => gen.generationId)))
                .all<CohortCoinMetadataRow & { generation_id: string }>(),
            3,
            signal,
          );
          for (const row of cohortMetaResult.results ?? []) {
            if (allowedCoins !== null && !allowedCoins.has(row.stablecoin_id)) continue;
            addGenForCoin(row.stablecoin_id, row.generation_id);
            cohortBytesByCoin.set(row.stablecoin_id, (cohortBytesByCoin.get(row.stablecoin_id) ?? 0) + row.payload_bytes);
            const genCoinKey = `${row.generation_id}\0${row.stablecoin_id}`;
            const partRef: MeasuredCohortPartRef = {
              generationId: row.generation_id,
              stablecoinId: row.stablecoin_id,
              part: row.part,
              payloadBytes: row.payload_bytes,
            };
            const list = quotePartsByGenAndCoin.get(genCoinKey);
            if (list) list.push(partRef);
            else quotePartsByGenAndCoin.set(genCoinKey, [partRef]);
          }
        }

        if (rowHistoryGens.length > 0) {
          const rowMetaResult = await runWithOverloadRetry(
            () =>
              db
                .prepare(
                  `SELECT DISTINCT generation_id, stablecoin_id, target_id, target_generation_id
                   FROM dex_measured_execution_quotes
                   WHERE generation_id IN (SELECT value FROM json_each(?))
                   ORDER BY stablecoin_id ASC, target_id ASC`,
                )
                .bind(JSON.stringify(rowHistoryGens.map((gen) => gen.generationId)))
                .all<{
                  generation_id: string;
                  stablecoin_id: string;
                  target_id: string;
                  target_generation_id: string;
                }>(),
            3,
            signal,
          );
          for (const row of rowMetaResult.results ?? []) {
            if (allowedCoins !== null && !allowedCoins.has(row.stablecoin_id)) continue;
            if (options.targetIds != null && !byTargetId.has(row.target_id)) continue;
            addGenForCoin(row.stablecoin_id, row.generation_id);
            const key = `${row.generation_id}\0${row.stablecoin_id}`;
            const list = rowTargetIdsByGenAndCoin.get(key);
            if (list) list.push(row.target_id);
            else rowTargetIdsByGenAndCoin.set(key, [row.target_id]);
            let tGens = rowTargetGenIdsByCoin.get(row.stablecoin_id);
            if (!tGens) {
              tGens = new Set<string>();
              rowTargetGenIdsByCoin.set(row.stablecoin_id, tGens);
            }
            tGens.add(row.target_generation_id);
          }
        }

        const knownTargetIdsByCoin = new Map<string, Set<string>>();
        for (const [targetId, entry] of byTargetId) {
          const coinId = entry.quotedTarget.stablecoinId;
          let set = knownTargetIdsByCoin.get(coinId);
          if (!set) {
            set = new Set<string>();
            knownTargetIdsByCoin.set(coinId, set);
          }
          set.add(targetId);
        }

        const coinIds = [...discoveredCoins].sort(compareMeasuredKey);
        const coinBatches = packCoinsIntoBoundedBatches(
          coinIds,
          cohortBytesByCoin,
          DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE,
          DEX_MEASURED_HISTORY_COHORT_BATCH_MAX_BYTES,
        );
        const historyGenById = new Map(historyGenerations.map((gen) => [gen.generationId, gen]));

        for (const coinBatch of coinBatches) {
          const lkgBlockedTargetIds = new Set<string>();
          const lkgBlockedCoins = new Set<string>();
          const touchedTargetIds = new Set<string>();
          const batchGenIdSet = new Set<string>();
          for (const coinId of coinBatch) {
            for (const genId of gensByCoin.get(coinId) ?? []) batchGenIdSet.add(genId);
          }
          const batchGenerations = historyGenerations.filter((gen) => batchGenIdSet.has(gen.generationId));
          if (batchGenerations.length === 0) continue;

          // Load targets for ONLY this coinBatch across referenced target generations.
          const neededTargetGenIds = new Set<string>();
          for (const gen of batchGenerations) {
            if (gen.targetGenerationId) neededTargetGenIds.add(gen.targetGenerationId);
          }
          for (const coinId of coinBatch) {
            for (const tGenId of rowTargetGenIdsByCoin.get(coinId) ?? []) neededTargetGenIds.add(tGenId);
          }
          await loadHistoricalTargetFormats([...neededTargetGenIds]);
          const cohortTargetGenIds = [...neededTargetGenIds].filter(
            (id) => targetFormatByGenId.get(id) === "cohort-json",
          );
          const rowTargetGenIds = [...neededTargetGenIds].filter(
            (id) => targetFormatByGenId.get(id) === "row",
          );
          const targetsByGenAndId = new Map<string, DexMeasuredExecutionTarget>();
          const coinBatchJson = JSON.stringify(coinBatch);

          if (cohortTargetGenIds.length > 0) {
            const targetMetaResult = await runWithOverloadRetry(
              () =>
                db
                  .prepare(
                    `SELECT generation_id, stablecoin_id, part, payload_bytes, record_count
                     FROM dex_measured_execution_target_cohorts
                     WHERE generation_id IN (SELECT value FROM json_each(?))
                       AND stablecoin_id IN (SELECT value FROM json_each(?))
                     ORDER BY generation_id ASC, stablecoin_id ASC, part ASC`,
                  )
                  .bind(JSON.stringify(cohortTargetGenIds), coinBatchJson)
                  .all<CohortCoinMetadataRow & { generation_id: string }>(),
              3,
              signal,
            );
            const targetParts: MeasuredCohortPartRef[] = (targetMetaResult.results ?? []).map((row) => ({
              generationId: row.generation_id,
              stablecoinId: row.stablecoin_id,
              part: row.part,
              payloadBytes: row.payload_bytes,
            }));
            const targetPartBatches = packCohortPartsIntoByteBoundedBatches(targetParts);
            const nextPartByGenCoin = new Map<string, number>();
            const corruptGenCoin = new Set<string>();
            for (const partBatch of targetPartBatches) {
              const targetRows: Array<MeasuredCohortRow | undefined> = await fetchTargetCohortPartBatch(
                db,
                partBatch,
                signal,
              );
              const returnedKeys = new Set(
                targetRows
                  .filter((row): row is MeasuredCohortRow => row != null)
                  .map((row) => `${row.generation_id}\0${row.stablecoin_id}\0${row.part}`),
              );
              for (const req of partBatch) {
                if (!returnedKeys.has(`${req.generationId}\0${req.stablecoinId}\0${req.part}`)) {
                  corruptGenCoin.add(`${req.generationId}\0${req.stablecoinId}`);
                }
              }
              for (let index = 0; index < targetRows.length; index++) {
                const row = targetRows[index];
                targetRows[index] = undefined;
                if (!row) continue;
                const genCoin = `${row.generation_id}\0${row.stablecoin_id}`;
                const expectedPart = nextPartByGenCoin.get(genCoin) ?? 0;
                if (row.part !== expectedPart || corruptGenCoin.has(genCoin)) {
                  corruptGenCoin.add(genCoin);
                  continue;
                }
                nextPartByGenCoin.set(genCoin, expectedPart + 1);
                const items = tryDecodeTargetCohortPayload(row);
                if (!items) {
                  corruptGenCoin.add(genCoin);
                  continue;
                }
                for (const item of items) {
                  const parsed = DexMeasuredExecutionTargetSchema.safeParse(item);
                  if (!parsed.success || parsed.data.stablecoinId !== row.stablecoin_id) {
                    corruptGenCoin.add(genCoin);
                    break;
                  }
                  targetsByGenAndId.set(`${row.generation_id}\0${parsed.data.targetId}`, parsed.data);
                }
              }
              targetRows.length = 0;
            }
            if (corruptGenCoin.size > 0) {
              for (const key of [...targetsByGenAndId.keys()]) {
                const target = targetsByGenAndId.get(key)!;
                const genId = key.slice(0, key.indexOf("\0"));
                if (corruptGenCoin.has(`${genId}\0${target.stablecoinId}`)) {
                  targetsByGenAndId.delete(key);
                }
              }
            }
          }

          if (rowTargetGenIds.length > 0) {
            const targetRowResult = await runWithOverloadRetry(
              () =>
                db
                  .prepare(
                    `SELECT generation_id, target_id, target_json
                     FROM dex_measured_execution_targets
                     WHERE generation_id IN (SELECT value FROM json_each(?))
                       AND stablecoin_id IN (SELECT value FROM json_each(?))`,
                  )
                  .bind(JSON.stringify(rowTargetGenIds), coinBatchJson)
                  .all<LegacyTargetRow>(),
              3,
              signal,
            );
            for (const row of targetRowResult.results ?? []) {
              const parsedJson = parseJson(row.target_json, { onFailure: () => undefined });
              if (!parsedJson.ok) continue;
              const parsed = DexMeasuredExecutionTargetSchema.safeParse(parsedJson.value);
              if (parsed.success && parsed.data.targetId === row.target_id) {
                targetsByGenAndId.set(`${row.generation_id}\0${row.target_id}`, parsed.data);
              }
            }
          }

          // Group batchGenerations into consecutive same-format, byte- and part-bounded
          // sub-batches while preserving exact published_at DESC, generation_id DESC ordering.
          const subBatches: Array<{
            format: MeasuredExecutionStorageFormat;
            gens: SupersededQuoteGeneration[];
            totalBytes: number;
            totalParts: number;
          }> = [];
          for (const gen of batchGenerations) {
            const genParts = gen.storageFormat === "cohort-json"
              ? coinBatch.flatMap((coinId) => quotePartsByGenAndCoin.get(`${gen.generationId}\0${coinId}`) ?? [])
              : [];
            const genBytes = genParts.reduce((sum, part) => sum + Math.max(0, part.payloadBytes), 0);
            const last = subBatches[subBatches.length - 1];
            if (
              last &&
              last.format === gen.storageFormat &&
              (gen.storageFormat === "row"
                ? last.gens.length < DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE
                : last.totalBytes + genBytes <= DEX_MEASURED_HISTORY_COHORT_BATCH_MAX_BYTES &&
                  last.totalParts + genParts.length <= DEX_MEASURED_COHORT_FETCH_MAX_PARTS)
            ) {
              last.gens.push(gen);
              last.totalBytes += genBytes;
              last.totalParts += genParts.length;
            } else {
              subBatches.push({
                format: gen.storageFormat,
                gens: [gen],
                totalBytes: genBytes,
                totalParts: genParts.length,
              });
            }
          }

          for (const subBatch of subBatches) {
            if (subBatch.format === "cohort-json") {
              const subBatchParts: MeasuredCohortPartRef[] = [];
              for (const gen of subBatch.gens) {
                for (const coinId of coinBatch) {
                  const parts = quotePartsByGenAndCoin.get(`${gen.generationId}\0${coinId}`);
                  if (parts) subBatchParts.push(...parts);
                }
              }
              const quotePartBatches = packCohortPartsIntoByteBoundedBatches(subBatchParts);
              interface StagedHistoricalQuoteCoin {
                nextPart: number;
                corrupt: boolean;
                records: PersistedMeasuredQuoteCohortRecord[];
                discoveredTargetIds: Set<string>;
              }
              const stagedByGenCoin = new Map<string, StagedHistoricalQuoteCoin>();
              const getStaged = (generationId: string, stablecoinId: string): StagedHistoricalQuoteCoin => {
                const key = `${generationId}\0${stablecoinId}`;
                let staged = stagedByGenCoin.get(key);
                if (!staged) {
                  staged = { nextPart: 0, corrupt: false, records: [], discoveredTargetIds: new Set() };
                  stagedByGenCoin.set(key, staged);
                }
                return staged;
              };
              for (const partBatch of quotePartBatches) {
                const rows: Array<MeasuredCohortRow | undefined> = await fetchQuoteCohortPartBatch(
                  db,
                  partBatch,
                  signal,
                );
                const returnedKeys = new Set(
                  rows
                    .filter((row): row is MeasuredCohortRow => row != null)
                    .map((row) => `${row.generation_id}\0${row.stablecoin_id}\0${row.part}`),
                );
                for (const req of partBatch) {
                  if (!returnedKeys.has(`${req.generationId}\0${req.stablecoinId}\0${req.part}`)) {
                    const staged = getStaged(req.generationId, req.stablecoinId);
                    staged.corrupt = true;
                    staged.records.length = 0;
                  }
                }
                for (let index = 0; index < rows.length; index++) {
                  const row = rows[index];
                  rows[index] = undefined;
                  if (!row) continue;
                  const staged = getStaged(row.generation_id, row.stablecoin_id);
                  if (staged.corrupt) continue;
                  if (row.part !== staged.nextPart) {
                    staged.corrupt = true;
                    staged.records.length = 0;
                    continue;
                  }
                  staged.nextPart += 1;
                  const decoded = tryDecodeQuoteCohortRow(row);
                  if (!decoded) {
                    staged.corrupt = true;
                    staged.records.length = 0;
                    continue;
                  }
                  for (const record of decoded) {
                    if (options.targetIds != null && !byTargetId.has(record.targetId)) continue;
                    if (staged.discoveredTargetIds.has(record.targetId)) {
                      staged.corrupt = true;
                      staged.records.length = 0;
                      break;
                    }
                    staged.discoveredTargetIds.add(record.targetId);
                    staged.records.push(record);
                  }
                }
                rows.length = 0;
              }
              // Commit atomically per (generation, coin) in exact published_at DESC order:
              // a corrupt or gapped later part rolls back earlier valid parts of the same
              // (generation, coin) and emits one integrity barrier per known coin target.
              for (const gen of subBatch.gens) {
                for (const coinId of coinBatch) {
                  const genCoinKey = `${gen.generationId}\0${coinId}`;
                  const expectedParts = quotePartsByGenAndCoin.get(genCoinKey);
                  if (!expectedParts || expectedParts.length === 0) continue;
                  const staged = stagedByGenCoin.get(genCoinKey);
                  stagedByGenCoin.delete(genCoinKey);
                  if (staged && staged.discoveredTargetIds.size > 0) {
                    let coinTargets = knownTargetIdsByCoin.get(coinId);
                    if (!coinTargets) {
                      coinTargets = new Set<string>();
                      knownTargetIdsByCoin.set(coinId, coinTargets);
                    }
                    for (const targetId of staged.discoveredTargetIds) coinTargets.add(targetId);
                  }
                  if (!staged || staged.corrupt || staged.nextPart !== expectedParts.length) {
                    lkgBlockedCoins.add(coinId);
                    for (const targetId of knownTargetIdsByCoin.get(coinId) ?? []) {
                      touchedTargetIds.add(targetId);
                      recordIntegrityBarrier(targetId, gen.generationId, gen.publishedAt, lkgBlockedTargetIds);
                    }
                    continue;
                  }
                  for (const record of staged.records) {
                    touchedTargetIds.add(record.targetId);
                    if (lkgBlockedCoins.has(coinId)) lkgBlockedTargetIds.add(record.targetId);
                    const targetGenerationMatches =
                      gen.targetGenerationId == null || record.targetGenerationId === gen.targetGenerationId;
                    const quotedTarget = targetGenerationMatches
                      ? (targetsByGenAndId.get(`${record.targetGenerationId}\0${record.targetId}`) ?? null)
                      : null;
                    const profileResult = record.profile != null
                      ? DexMeasuredExecutionProfileSchema.safeParse(record.profile)
                      : null;
                    const profileParseFailed = record.profile != null && !profileResult?.success;
                    const profile = profileResult?.success ? profileResult.data : null;
                    const coherent =
                      !profileParseFailed &&
                      quotedTarget !== null &&
                      isCoherentHistoricalQuoteRow(
                        {
                          generation_id: gen.generationId,
                          target_generation_id: record.targetGenerationId,
                          target_id: record.targetId,
                          status: record.status,
                          failure_reason: record.failureReason,
                          quote_profile_json: record.profile != null ? "cohort-profile" : null,
                        },
                        quotedTarget,
                        profile,
                      );
                    applyHistoricalQuoteObservation({
                      generationId: gen.generationId,
                      targetGenerationId: record.targetGenerationId,
                      targetId: record.targetId,
                      status: record.status,
                      failureReason: record.failureReason,
                      quotePublishedAt: gen.publishedAt,
                      quotedTarget,
                      profile,
                      coherent,
                    }, lkgBlockedTargetIds);
                  }
                }
              }
            } else {
              const targetIdSet = new Set<string>();
              for (const gen of subBatch.gens) {
                for (const coinId of coinBatch) {
                  for (const targetId of rowTargetIdsByGenAndCoin.get(`${gen.generationId}\0${coinId}`) ?? []) {
                    targetIdSet.add(targetId);
                  }
                }
              }
              const subBatchTargetIds = [...targetIdSet].sort(compareMeasuredKey);
              const subBatchGenIdsJson = JSON.stringify(subBatch.gens.map((gen) => gen.generationId));
              for (let offset = 0; offset < subBatchTargetIds.length; offset += DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE) {
                const targetIdBatch = subBatchTargetIds.slice(offset, offset + DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE);
                const quoteRowResult = await runWithOverloadRetry(
                  () =>
                    db
                      .prepare(
                        `SELECT generation_id, target_generation_id, target_id, status, failure_reason, quote_profile_json
                         FROM dex_measured_execution_quotes
                         WHERE generation_id IN (SELECT value FROM json_each(?))
                           AND target_id IN (SELECT value FROM json_each(?))`,
                      )
                      .bind(subBatchGenIdsJson, JSON.stringify(targetIdBatch))
                      .all<QuoteRow>(),
                  3,
                  signal,
                );
                const rows = (quoteRowResult.results ?? []).sort((left, right) => {
                  const leftPub = historyGenById.get(left.generation_id)?.publishedAt ?? 0;
                  const rightPub = historyGenById.get(right.generation_id)?.publishedAt ?? 0;
                  if (leftPub !== rightPub) return rightPub - leftPub;
                  if (left.generation_id !== right.generation_id) {
                    return compareMeasuredKey(right.generation_id, left.generation_id);
                  }
                  return compareMeasuredKey(left.target_id, right.target_id);
                });
                for (const row of rows) {
                  const gen = historyGenById.get(row.generation_id);
                  if (!gen) continue;
                  touchedTargetIds.add(row.target_id);
                  const quotedTarget = targetsByGenAndId.get(`${row.target_generation_id}\0${row.target_id}`) ?? null;
                  if (quotedTarget && lkgBlockedCoins.has(quotedTarget.stablecoinId)) {
                    lkgBlockedTargetIds.add(row.target_id);
                  }
                  const profileJson = row.quote_profile_json
                    ? parseJson(row.quote_profile_json, { onFailure: () => undefined })
                    : null;
                  if (row.quote_profile_json != null && !profileJson?.ok) {
                    applyHistoricalQuoteObservation({
                      generationId: row.generation_id,
                      targetGenerationId: row.target_generation_id,
                      targetId: row.target_id,
                      status: row.status,
                      failureReason: row.failure_reason,
                      quotePublishedAt: gen.publishedAt,
                      quotedTarget: null,
                      profile: null,
                      coherent: false,
                    }, lkgBlockedTargetIds);
                    continue;
                  }
                  const profileResult = profileJson?.ok
                    ? DexMeasuredExecutionProfileSchema.safeParse(profileJson.value)
                    : null;
                  const profile = profileResult?.success ? profileResult.data : null;
                  const coherent = quotedTarget !== null && isCoherentHistoricalQuoteRow(row, quotedTarget, profile);
                  applyHistoricalQuoteObservation({
                    generationId: row.generation_id,
                    targetGenerationId: row.target_generation_id,
                    targetId: row.target_id,
                    status: row.status,
                    failureReason: row.failure_reason,
                    quotePublishedAt: gen.publishedAt,
                    quotedTarget,
                    profile,
                    deferredProfileJson: row.quote_profile_json,
                    coherent,
                  }, lkgBlockedTargetIds);
                }
              }
            }
          }

          targetsByGenAndId.clear();
          for (const targetId of touchedTargetIds) finalizeHistoryTarget(targetId);
        }
      }
    }
  } catch (error) {
    // Current-generation evidence remains usable if the optional LKG read fails.
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "measured_execution.lkg_enrichment_failed",
      job: "sync-dex-liquidity",
      message: "Could not enrich current DEX measured evidence with last-known-good history",
      error,
    });
  }

  for (const [targetId] of byTargetId) {
    if (historyFinalizedTargetIds.has(targetId)) continue;
    finalizeHistoryTarget(targetId);
  }

  const historicalDeterministicFailuresByStablecoin = new Map<string, Map<string, string>>();
  for (const [scopedKey, failure] of newestDeterministicFailureByPool) {
    const measured = newestMeasuredByPool.get(scopedKey);
    if (measured && isStrictlyNewer(measured, failure)) continue;
    const byPool = historicalDeterministicFailuresByStablecoin.get(failure.stablecoinId) ?? new Map<string, string>();
    byPool.set(failure.poolKey, failure.reason);
    historicalDeterministicFailuresByStablecoin.set(failure.stablecoinId, byPool);
  }

  return {
    quoteGenerationId,
    targetGenerationId,
    publishedAt: latestPublishedAt,
    byTargetId,
    ...(historicalDeterministicFailuresByStablecoin.size > 0
      ? { historicalDeterministicFailuresByStablecoin }
      : {}),
  };
}
