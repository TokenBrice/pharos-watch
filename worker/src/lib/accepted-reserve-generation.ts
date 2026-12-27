import { LIVE_RESERVE_FRESHNESS_SEC } from "./live-reserve-policy";
import { AcceptedReserveGenerationSchema, AcceptedReserveSnapshotSchema, RedemptionReserveRunMetadataSchema, type AcceptedReserveGeneration, type ConsumedReserveInput } from "@shared/types/accepted-reserve-generation";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { computeLiveReserveConfigFingerprint, getLiveReserveAdapterDefinition, getLiveReserveAdapterValidationPolicy } from "@shared/lib/live-reserve-adapters";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC, resolveLiveReserveSourceAgeBudget } from "@shared/lib/live-reserve-freshness";
import { getRedemptionBackstopConfig } from "@shared/lib/redemption-backstops";
import { REDEMPTION_BACKSTOP_PROVIDER_IDS } from "@shared/lib/redemption-backstop-providers";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { sha256Hex } from "./hash";
import { isD1DeadlineExpiredError, isRetriableD1OverloadError, runWithOverloadRetry, type OverloadRetryOptions } from "./d1-overload-retry";
import { publishFencedAtomicBatch } from "./fenced-atomic-publish";
import { logWorkerEvent } from "./structured-log";
import { hasFatalReserveWarnings } from "./live-reserves/store-shared";
import type { RedemptionBackstopEntry } from "@shared/types/redemption";
import type { ReserveSnapshotMetadataRecord } from "./live-reserves/store-shared";
import { assessReserveSnapshotFreshness, evaluateLiveReserveAdmission, hasScoringEligibleLiveReserveFreshness } from "./live-reserves/store-snapshot-state";
import { parseSnapshotMetadata, parseWarningsStrict } from "./live-reserves/store-row-decoding";
import { decodeLiveReserveRedemptionTelemetry, LiveReserveDiagnosticsSchema, type ReserveSyncStatus } from "@shared/types/live-reserves";
import type { ScheduledCheckpointIdentity } from "./scheduled-checkpoint-primitives";
import type { CronResult } from "./cron-logger";
import { currentRedemptionHold } from "./redemption-backstop/reserve-reading";
import { createRedemptionEvidenceIndex, matchesRedemptionOutputs } from "./redemption-backstop/live-metadata";

export const ACCEPTED_RESERVE_GENERATION_KEY = "live-reserves:accepted-generation:v2";
export class AcceptedReserveViewError extends Error {
  constructor(readonly reason: "accepted-reserve-view-unavailable" | "accepted-reserve-view-invalid") { super(reason); }
}

async function contentDigest(value: Omit<AcceptedReserveGeneration, "contentSha256">): Promise<string> {
  return sha256Hex(stableJsonStringifyV1(value));
}

async function decodeAcceptedReserveGeneration(value: string): Promise<AcceptedReserveGeneration> {
  try {
    const envelope = AcceptedReserveGenerationSchema.parse(JSON.parse(value));
    const { contentSha256, ...content } = envelope;
    if (await contentDigest(content) !== contentSha256) throw new Error("digest mismatch");
    return envelope;
  } catch { throw new AcceptedReserveViewError("accepted-reserve-view-invalid"); }
}

interface ReserveReadOptions extends OverloadRetryOptions {
  signal?: AbortSignal;
}

function readSealRow(db: D1Database, options: ReserveReadOptions, maxRetries = 3) {
  return runWithOverloadRetry(() => db.prepare("SELECT value FROM cache WHERE key = ?")
    .bind(ACCEPTED_RESERVE_GENERATION_KEY).first<{ value: string }>(), maxRetries, options.signal, options);
}

export async function loadAcceptedReserveGeneration(db: D1Database, options: ReserveReadOptions = {}): Promise<AcceptedReserveGeneration> {
  let row: { value: string } | null;
  try { row = await readSealRow(db, options); }
  catch (error) {
    logWorkerEvent({ scope: "lib", event: "accepted-reserve-load-failed", message: "Failed to load accepted reserve generation", error });
    if (options.signal?.aborted) throw error;
    throw new AcceptedReserveViewError("accepted-reserve-view-unavailable");
  }
  if (!row) throw new AcceptedReserveViewError("accepted-reserve-view-unavailable");
  return decodeAcceptedReserveGeneration(row.value);
}

class ReserveSealError extends Error {
  readonly code: string;
  constructor(phase: string, cause: unknown) {
    super(`reserve-seal:${phase}: ${String(cause)}`, { cause });
    const prefix = isRetriableD1OverloadError(cause)
      ? "reserve-seal-overload"
      : isD1DeadlineExpiredError(cause)
        ? "reserve-seal-deadline"
        : "reserve-seal";
    this.code = `${prefix}:${phase}`;
  }
}

async function sealPhase<T>(phase: string, options: ReserveReadOptions, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ReserveSealError || options.signal?.aborted) throw error;
    throw new ReserveSealError(phase, error);
  }
}

interface ProjectedMemberRow {
  stablecoin_id: string; fetched_at: number | null; source: string | null; attempt_id: string | null;
  metadata: string | null; warnings: string | null; warning_count: number | null;
  state_metadata: string | null; state_warnings: string | null;
  adapter_source_model: string | null; adapter_evidence_class: string | null; config_fingerprint: string | null;
  slice_count: number | null; last_success_at: number | null; last_success_attempt_id: string | null;
  last_attempt_id: string | null; last_attempted_at: number | null; last_status: ReserveSyncStatus | null;
}

/** Only the lease-owned producer may publish. The child and acceptance share one D1 transaction. */
export async function sealAcceptedReserveGeneration(
  db: D1Database,
  identity: ScheduledCheckpointIdentity,
  queueHash: string,
  memberIds: readonly string[],
  result: CronResult,
  completedAtSec = Math.floor(Date.now() / 1000),
  options: { signal?: AbortSignal; deadlineMs?: number } = {},
): Promise<AcceptedReserveGeneration | null> {
  if (identity.scheduleKey !== "fourHourlyReserveSync" || identity.job !== "sync-live-reserves" || (result.status !== "ok" && result.status !== "degraded")) return null;
  const retry: ReserveReadOptions = {
    ...options, waitOutResourceWindow: true,
    onRetryWait: (delayMs, { attempt, waitedOutWindow }) =>
      logWorkerEvent({ scope: "lib", level: "warn", event: "reserve-seal-retry", job: identity.job,
        message: "Waiting to retry reserve seal", metadata: { slotStartedAt: identity.slotStartedAt, delayMs, attempt, waitedOutWindow } }),
  };
  const rows = await sealPhase("load-cohort", retry, () => runWithOverloadRetry(() => db.prepare(`WITH cohort AS (SELECT value AS stablecoin_id FROM json_each(?))
    SELECT cohort.stablecoin_id, c.fetched_at, c.source, c.attempt_id, c.metadata, c.warnings, c.warning_count,
      c.adapter_source_model, c.adapter_evidence_class, c.config_fingerprint,
      CASE WHEN json_valid(c.slices) AND json_type(c.slices) = 'array' THEN json_array_length(c.slices) ELSE NULL END AS slice_count,
      s.last_success_at, s.last_success_attempt_id, s.last_attempt_id, s.last_attempted_at, s.last_status, s.metadata AS state_metadata, s.warnings AS state_warnings
    FROM cohort LEFT JOIN reserve_composition c USING (stablecoin_id) LEFT JOIN reserve_sync_state s USING (stablecoin_id)
    ORDER BY cohort.stablecoin_id`).bind(JSON.stringify(memberIds)).all<ProjectedMemberRow>(), 3, retry.signal, retry));
  if (rows.results.length !== memberIds.length || new Set(rows.results.map((row) => row.stablecoin_id)).size !== memberIds.length || rows.results.some((row) => !memberIds.includes(row.stablecoin_id))) throw new Error("accepted reserve member census mismatch");
  const content: Omit<AcceptedReserveGeneration, "contentSha256"> = {
    schemaVersion: 2, generationId: `reserve:${identity.slotStartedAt}:${queueHash}`,
    root: { scheduleKey: "fourHourlyReserveSync", slotStartedAt: identity.slotStartedAt, queueHash },
    sealedBy: { attemptNo: identity.attemptNo, executionGeneration: identity.executionGeneration, invocationId: identity.invocationId },
    producerCompletedAtSec: completedAtSec,
    members: rows.results.map((row) => {
      const legacyFallback = !row.attempt_id && !row.last_success_attempt_id && row.last_success_at === row.fetched_at && row.last_attempted_at === row.fetched_at && row.last_status !== "error" && row.last_status !== "skipped";
      const metadata = parseSnapshotMetadata(row.metadata);
      const parsedWarnings = parseWarningsStrict(row.warnings);
      const warnings = parsedWarnings.warnings ?? [];
      const finalMetadata = legacyFallback && Object.keys(metadata).length === 0 ? parseSnapshotMetadata(row.state_metadata) : metadata;
      const selectedWarnings = legacyFallback && warnings.length === 0 && !parsedWarnings.issue
        ? parseWarningsStrict(row.state_warnings, row.warning_count)
        : parseWarningsStrict(row.warnings, row.warning_count);
      const finalWarnings = selectedWarnings.warnings ?? [];
      const adapterKey = WORKER_TRACKED_META_BY_ID.get(row.stablecoin_id)?.liveReservesConfig?.adapter;
      const adapter = adapterKey ? getLiveReserveAdapterDefinition(adapterKey) : undefined;
      let malformed = parsedWarnings.issue != null || selectedWarnings.issue != null ||
        hasFatalReserveWarnings(finalWarnings) || decodeLiveReserveRedemptionTelemetry(finalMetadata).status === "invalid";
      const diag = finalMetadata.diag;
      if (diag && Object.prototype.hasOwnProperty.call(diag, "rawSumDeviation") &&
        !LiveReserveDiagnosticsSchema.shape.rawSumDeviation.unwrap().safeParse(diag.rawSumDeviation).success) malformed = true;
      try {
        const selectedMetadata = finalMetadata === metadata ? row.metadata : row.state_metadata;
        const rawMetadata: unknown = selectedMetadata ? JSON.parse(selectedMetadata) : {};
        if (!rawMetadata || typeof rawMetadata !== "object" || Array.isArray(rawMetadata)) malformed = true;
      } catch { malformed = true; }
      const parsed = AcceptedReserveSnapshotSchema.safeParse({ stablecoinId: row.stablecoin_id, fetchedAt: row.fetched_at, attemptId: row.attempt_id ?? null,
        source: row.source, metadata: finalMetadata, warnings: finalWarnings, warningCount: row.warning_count ?? finalWarnings.length,
        adapterSourceModel: row.adapter_source_model ?? adapter?.sourceModel, adapterEvidenceClass: row.adapter_evidence_class ?? adapter?.evidenceClass, configFingerprint: row.config_fingerprint ?? null,
        sliceCount: row.slice_count, lastSuccessAt: row.last_success_at, lastSuccessAttemptId: row.last_success_attempt_id ?? null });
      return { stablecoinId: row.stablecoin_id, snapshot: parsed.success && !malformed ? parsed.data : null,
        latestAttempt: {
          ...(row.last_status === "error" && parseSnapshotMetadata(row.state_metadata).redemptionReadFailed === true
            ? { redemptionReadFailed: true as const } : {}),
          attemptId: row.last_attempt_id ?? null, attemptedAt: row.last_attempted_at ?? null, status: row.last_status ?? null } };
    }),
  };
  const envelope = AcceptedReserveGenerationSchema.parse({ ...content, contentSha256: await contentDigest(content) });
  const fence = `schedule_key = ? AND slot_started_at = ? AND job = ? AND attempt_no = ? AND execution_generation = ? AND invocation_id = ?
    AND state IN ('running', 'recovering') AND queue_hash = ? AND items_total = ? AND items_done = items_total
    AND next_item_key IS NULL AND current_item_key IS NULL AND current_domain_attempt_id IS NULL`;
  const binds = [identity.scheduleKey, identity.slotStartedAt, identity.job, identity.attemptNo, identity.executionGeneration, identity.invocationId, queueHash, memberIds.length];
  // Validate the entire prior envelope, not just its root clock. Exact-value CAS
  // repairs invalid acceptance; a concurrent older root may still be superseded.
  const prior = await sealPhase("load-prior", retry, () => readSealRow(db, retry));
  let replacePrior = true;
  if (prior) {
    try {
      const accepted = await decodeAcceptedReserveGeneration(prior.value);
      replacePrior = accepted.root.slotStartedAt < envelope.root.slotStartedAt;
    } catch (error) {
      if (!(error instanceof AcceptedReserveViewError)) throw error;
    }
  }
  const serialized = JSON.stringify(envelope);
  const encoder = new TextEncoder();
  const envelopeBytes = encoder.encode(serialized).byteLength;
  const priorEnvelopeBytes = prior ? encoder.encode(prior.value).byteLength : null;
  logWorkerEvent({
    scope: "lib", level: Math.max(envelopeBytes, priorEnvelopeBytes ?? 0) > 1_000_000 ? "warn" : "info",
    event: "reserve-seal-bytes", job: identity.job, message: "Reserve seal UTF-8 bind sizes",
    metadata: { generationId: envelope.generationId, envelopeBytes, priorEnvelopeBytes },
  });
  const readback = (allowPastDeadline = false) => sealPhase("readback-seal", retry, async () => {
    const readOptions = allowPastDeadline ? { ...retry, deadlineMs: undefined, waitOutResourceWindow: false } : retry;
    const row = await readSealRow(db, readOptions, allowPastDeadline ? 1 : 3);
    return row ? decodeAcceptedReserveGeneration(row.value) : null;
  });
  const published = await sealPhase("seal-batch", retry, () => publishFencedAtomicBatch<AcceptedReserveGeneration | "acknowledged">(db, {
    ...retry,
    buildStatements: () => [
      db.prepare(`UPDATE worker_scheduled_checkpoints SET child_dispositions_json = json_set(child_dispositions_json, '$."sync-live-reserves"', 'completed'), updated_at = ? WHERE ${fence} AND json_extract(child_dispositions_json, '$."sync-live-reserves"') IN ('running', 'completed')`).bind(completedAtSec, ...binds),
      db.prepare(`INSERT INTO cache (key, value, updated_at) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM worker_scheduled_checkpoints WHERE ${fence} AND json_extract(child_dispositions_json, '$."sync-live-reserves"') = 'completed')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        WHERE (cache.value = ? AND ? = 1)
          OR CASE WHEN json_valid(cache.value) THEN json_extract(cache.value, '$.root.slotStartedAt') < json_extract(excluded.value, '$.root.slotStartedAt') ELSE 0 END`).bind(ACCEPTED_RESERVE_GENERATION_KEY, serialized, completedAtSec, ...binds, prior?.value ?? null, replacePrior ? 1 : 0),
    ],
    committed: ([checkpoint]) => checkpoint.meta.changes === 1 ? "acknowledged" : null,
    verifyCommitted: async () => {
      const served = await readback(true);
      return served?.generationId === envelope.generationId && served.contentSha256 === envelope.contentSha256 ? served : null;
    },
  }));
  // Only an acknowledged checkpoint update may accept an older replay's
  // retained same-root or newer seal instead of this exact generation.
  if (published !== "acknowledged") return published;
  const served = await readback(true);
  if (!served) throw new AcceptedReserveViewError("accepted-reserve-view-unavailable");
  return served;
}

export function acceptedReserveMetadataMap(envelope: AcceptedReserveGeneration, now: number): Map<string, ReserveSnapshotMetadataRecord> {
  const map = new Map<string, ReserveSnapshotMetadataRecord>();
  for (const member of envelope.members) {
    const snapshot = member.snapshot;
    if (!snapshot || hasFatalReserveWarnings(snapshot.warnings)) continue;
    const admission = evaluateLiveReserveAdmission(snapshot, snapshot, WORKER_TRACKED_META_BY_ID.get(member.stablecoinId), now);
    if (admission.reasons.includes("config-mismatch")) continue;
    map.set(member.stablecoinId, { stablecoinId: member.stablecoinId, fetchedAt: snapshot.fetchedAt, source: snapshot.source, metadata: snapshot.metadata,
      warningCount: snapshot.warningCount, warnings: snapshot.warnings, sourceModel: snapshot.adapterSourceModel, evidenceClass: snapshot.adapterEvidenceClass,
      ...(member.latestAttempt.redemptionReadFailed ? { redemptionReadFailed: true } : {}),
      syncStatus: member.latestAttempt.status ?? "skipped", admission });
  }
  return map;
}

export function consumedReserveInput(
  envelope: AcceptedReserveGeneration,
  stablecoinId: string,
  record: ReserveSnapshotMetadataRecord,
  evidenceFor?: ReturnType<typeof createRedemptionEvidenceIndex>,
): ConsumedReserveInput {
  const clock = record.admission?.freshness?.assessedAt;
  if (clock == null) throw new Error("selected reserve input has no admission identity");
  const selected = (evidenceFor ?? createRedemptionEvidenceIndex(envelope, new Map([[stablecoinId, record]]), clock))(stablecoinId);
  if (!selected || selected.record !== record) throw new Error("selected reserve input has no admission identity");
  const { snapshot, observation, freshness } = selected;
  const live = observation.admission.independentNestedEvidence ? observation.live : null;
  // Preserve the composition verdict verbatim. Only separately admitted exact
  // on-chain redemption evidence may carry a second, capacity-scoped clock.
  const redemption = observation.telemetry;
  const redemptionCapacityEvidence = live?.canUseCapacity && redemption?.sourceTimestamp != null &&
    Number.isSafeInteger(redemption.sourceTimestamp) && redemption.sourceTimestamp > 0 &&
    redemption.blockNumber != null && Number.isSafeInteger(redemption.blockNumber) && redemption.blockNumber > 0 &&
    redemption.outputAssetKeys?.length
    ? { sourceTimestamp: redemption.sourceTimestamp, blockNumber: redemption.blockNumber, outputAssetKeys: redemption.outputAssetKeys }
    : undefined;
  return { generationId: envelope.generationId, contentSha256: envelope.contentSha256, stablecoinId, attemptId: snapshot.attemptId, configFingerprint: snapshot.configFingerprint, freshness,
    ...(observation.live.canUseCapacity && redemption?.heldReading ? { heldRedemption: redemption.heldReading } : {}),
    ...(redemptionCapacityEvidence ? { redemptionCapacityEvidence } : {}) };
}

export type RedemptionReserveQuarantineReason = "config-mismatch" | "freshness-unverified" | "stale";

/**
 * `state` judges the run's binding integrity; an asset whose consumed reserve
 * evidence is no longer scoring-admissible is quarantined alone (R8) so one
 * coin cannot withhold every redemption row.
 */
export interface ConsumedRedemptionReserveAssessment {
  state: "fresh" | "unavailable";
  quarantined: Readonly<Record<string, RedemptionReserveQuarantineReason>>;
  /**
   * Safety Score 10.26 bounded carry-forward: evidence fresh at the run's own
   * assessment but past a source/fetch budget at `now`, admitted until the
   * run clock plus two producer intervals. Present only when non-empty.
   */
  carriedForward?: Readonly<Record<string, ConsumedRedemptionReserveCarry>>;
}

export interface ConsumedRedemptionReserveCarry {
  reserveGenerationId: string;
  assessedAtSec: number;
  ageSec: number;
  carriedUntilSec: number;
}

/** The redemption run's own output budget: the next scheduled run plus one retry. */
export const CONSUMED_RESERVE_CARRY_FORWARD_SEC = CRON_INTERVALS["sync-redemption-backstops"] * 2;

const UNAVAILABLE_CONSUMED_RESERVES: ConsumedRedemptionReserveAssessment = { state: "unavailable", quarantined: {} };

/** Immutable row census is mandatory; no inferred bindings for legacy manifests. */
export function assessConsumedRedemptionReserves(entries: readonly RedemptionBackstopEntry[], metadata: unknown, runClockSec: number, now: number): ConsumedRedemptionReserveAssessment {
  const parsed = RedemptionReserveRunMetadataSchema.safeParse(metadata);
  if (!parsed.success || parsed.data.runClockSec !== runClockSec) return UNAVAILABLE_CONSUMED_RESERVES;
  const census = parsed.data.consumedReserveInputs;
  const quarantined: Record<string, RedemptionReserveQuarantineReason> = {};
  const carriedForward: Record<string, ConsumedRedemptionReserveCarry> = {};
  const carriedUntilSec = runClockSec + CONSUMED_RESERVE_CARRY_FORWARD_SEC;
  // Stale at the run's own assessment is never admitted; stale only at the
  // consumer clock is carried within the run's budget, naming age and generation.
  const admitStale = (stablecoinId: string, staleAt: (clockSec: number) => boolean, observedAtSec: number, reserveGenerationId: string) => {
    if (!staleAt(now)) return;
    if (staleAt(runClockSec) || now > carriedUntilSec) quarantined[stablecoinId] = "stale";
    else carriedForward[stablecoinId] = { reserveGenerationId, assessedAtSec: runClockSec, ageSec: now - observedAtSec, carriedUntilSec };
  };
  let consumed = 0;
  for (const entry of entries) {
    const input = entry.reserveInput;
    if (!input) { if (census[entry.stablecoinId]) return UNAVAILABLE_CONSUMED_RESERVES; continue; }
    consumed++;
    if (!census[entry.stablecoinId]) return UNAVAILABLE_CONSUMED_RESERVES;
    if (input.stablecoinId !== entry.stablecoinId || input.generationId !== parsed.data.reserveGenerationId || input.contentSha256 !== parsed.data.reserveContentSha256 || stableJsonStringifyV1(census[entry.stablecoinId]) !== stableJsonStringifyV1(input) || input.attemptId !== input.freshness.attemptId) return UNAVAILABLE_CONSUMED_RESERVES;
    const f = input.freshness;
    if (f.fetchedAt === null || f.fetchedAt > runClockSec || f.assessedAt !== runClockSec || f.fetchAgeSec !== f.assessedAt - f.fetchedAt || f.fetchBudgetSec !== LIVE_RESERVE_FRESHNESS_SEC) return UNAVAILABLE_CONSUMED_RESERVES;
    const coin = WORKER_TRACKED_META_BY_ID.get(entry.stablecoinId);
    const config = coin?.liveReservesConfig;
    if (!coin || !config || config.suspended || computeLiveReserveConfigFingerprint(config) !== input.configFingerprint) {
      quarantined[entry.stablecoinId] = "config-mismatch";
      continue;
    }
    const snapshot = { fetchedAt: f.fetchedAt, attemptId: f.attemptId, metadata: {
      ...(f.freshnessMode !== null ? { freshnessMode: f.freshnessMode } : {}),
      ...(f.sourceTimestamp !== null ? { sourceTimestamp: f.sourceTimestamp } : {}),
      diag: { invalidFreshness: f.sourceFreshnessInvalid },
    } };
    // This is a hard deadline. The ordinary run-to-run carry below cannot renew it.
    const hold = input.heldRedemption;
    if (hold && (!currentRedemptionHold(entry.stablecoinId, hold, runClockSec) ||
        !currentRedemptionHold(entry.stablecoinId, hold, now))) {
      quarantined[entry.stablecoinId] = "stale";
      continue;
    }
    const capacityEvidence = input.redemptionCapacityEvidence;
    const undatedCapUsd = input.undatedCapacityCapUsd;
    if (undatedCapUsd !== undefined) {
      // An undated amount may only hold a configured fallback down. Its fetch is the one clock it has.
      const fetchedAt = f.fetchedAt;
      const model = getRedemptionBackstopConfig(entry.stablecoinId)?.capacityModel;
      const fallbackRatio = model?.kind === "reserve-sync-metadata" ? model.fallbackRatio : undefined;
      if (f.freshnessMode !== "unverified" || f.sourceFreshnessInvalid ||
          entry.provider !== REDEMPTION_BACKSTOP_PROVIDER_IDS.RESERVE_SYNC_FALLBACK ||
          fallbackRatio === undefined || entry.immediateCapacityRatio == null || entry.immediateCapacityRatio > fallbackRatio ||
          entry.immediateCapacityUsd == null || entry.immediateCapacityUsd > undatedCapUsd) quarantined[entry.stablecoinId] = "freshness-unverified";
      else if (f.stale) quarantined[entry.stablecoinId] = "stale";
      else admitStale(entry.stablecoinId, (clockSec) => clockSec - fetchedAt > LIVE_RESERVE_FRESHNESS_SEC, fetchedAt, input.generationId);
    } else if (capacityEvidence) {
      const model = getRedemptionBackstopConfig(entry.stablecoinId)?.capacityModel;
      const requiredOutputs = model?.kind === "reserve-sync-metadata" || model?.kind === "executable-observer"
        ? model.requiredOutputAssetKeys : undefined;
      // The sealed exception is only for timestamp-less composition. It cannot
      // repair a broken disclosure, renew old blocks, or switch route outputs.
      if (f.freshnessMode !== "unverified" || f.sourceFreshnessInvalid ||
          entry.sourceMode !== "dynamic" || entry.freshnessKind !== "same-run-onchain" ||
          entry.sourceTimestamp !== capacityEvidence.sourceTimestamp || entry.liveHolderEligibility == null ||
          (entry.capacityKind !== "live-direct" && entry.capacityKind !== "live-direct-bounded" &&
            entry.capacityKind !== "live-queue" && entry.capacityKind !== "live-proxy-validated") ||
          !requiredOutputs?.length || !matchesRedemptionOutputs(requiredOutputs, capacityEvidence.outputAssetKeys) ||
          capacityEvidence.sourceTimestamp > f.fetchedAt + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC ||
          capacityEvidence.sourceTimestamp > runClockSec + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC) {
        quarantined[entry.stablecoinId] = "freshness-unverified";
        continue;
      }
      const { sourceAgeBudgetSec } = resolveLiveReserveSourceAgeBudget(
        config.scoring?.maxSourceAgeSec, getLiveReserveAdapterValidationPolicy(config.adapter)?.maxSourceAgeSec,
        LIVE_RESERVE_FRESHNESS_SEC,
      );
      const fetchedAt = f.fetchedAt;
      if (f.stale) quarantined[entry.stablecoinId] = "stale";
      else admitStale(entry.stablecoinId, (clockSec) => clockSec - fetchedAt > LIVE_RESERVE_FRESHNESS_SEC ||
          clockSec - capacityEvidence.sourceTimestamp > Math.min(sourceAgeBudgetSec, LIVE_RESERVE_FRESHNESS_SEC),
        capacityEvidence.sourceTimestamp, input.generationId);
    } else if (!hasScoringEligibleLiveReserveFreshness(snapshot.metadata, now)) quarantined[entry.stablecoinId] = "freshness-unverified";
    else if (f.stale) quarantined[entry.stablecoinId] = "stale";
    else admitStale(entry.stablecoinId, (clockSec) => assessReserveSnapshotFreshness(snapshot, coin, clockSec, LIVE_RESERVE_FRESHNESS_SEC).stale,
      f.sourceTimestamp ?? f.fetchedAt, input.generationId);
  }
  if (consumed !== Object.keys(census).length) return UNAVAILABLE_CONSUMED_RESERVES;
  return { state: "fresh", quarantined, ...(Object.keys(carriedForward).length > 0 ? { carriedForward } : {}) };
}
