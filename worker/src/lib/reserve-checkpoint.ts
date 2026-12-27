import { unixNowSec as nowSec } from "@shared/lib/time-constants";
import { ScheduledChildDispositionSchema, type ScheduledChildDisposition } from "@shared/types/live-reserves";
import {
  flattenScheduledSlotPlanJobs,
  getScheduledSlotPlanChainPrerequisites,
  SCHEDULED_SLOT_PLANS,
} from "@shared/lib/scheduled-runner-registry";
import {
  LIVE_RESERVE_QUEUE_HASH,
  SYNC_ORDERED_CONFIGURED_COINS,
} from "./live-reserves/sync-queue-roster";
import type { LiveReserveCohortGrading } from "../cron/sync-live-reserves-shared";
import { runWithOverloadRetry, type OverloadRetryOptions } from "./d1-overload-retry";
import { runVerifiedCas } from "./fenced-atomic-publish";
import { logWorkerEvent } from "./structured-log";
import { hasActiveChildLeaseForScheduledSlot } from "./scheduled-slot-reconciliation";
import { parseJsonObject } from "./json-parse";
import {
  getReserveProducerPriority,
  reserveRecoveryAdmissionSql,
  type ReserveProducerPriority,
} from "./reserve-producer-priority";
import {
  identityBinds,
  identityWhereSql,
  ScheduledCheckpointOwnershipLostError,
  type ScheduledCheckpointIdentity,
} from "./scheduled-checkpoint-primitives";

export type ScheduledCheckpointState =
  | "running"
  | "ready"
  | "recovering"
  | "completed"
  | "failed"
  | "platform_abandoned";



export interface ScheduledRecoveryCheckpoint extends ScheduledCheckpointIdentity {
  workerVersion: string | null;
  queueHash: string;
  state: ScheduledCheckpointState;
  nextItemKey: string | null;
  currentItemKey: string | null;
  currentDomainAttemptId: string | null;
  itemsDone: number;
  itemsTotal: number;
  childDispositions: Record<string, ScheduledChildDisposition>;
  cohortGrading?: LiveReserveCohortGrading;
  recoveryOwner: string | null;
  recoveryLeaseUntil: number | null;
  sourceAttemptNo: number | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

interface ScheduledCheckpointRow {
  schedule_key: string;
  slot_started_at: number;
  job: string;
  attempt_no: number;
  execution_generation: number;
  invocation_id: string;
  worker_version: string | null;
  queue_hash: string;
  state: ScheduledCheckpointState;
  next_item_key: string | null;
  current_item_key: string | null;
  current_domain_attempt_id: string | null;
  items_done: number;
  items_total: number;
  child_dispositions_json: string;
  recovery_owner: string | null;
  recovery_lease_until: number | null;
  source_attempt_no: number | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export interface BeginLiveReserveCheckpointInput {
  slotStartedAt: number;
  invocationId: string;
  workerVersion?: string | null;
  nowSec?: number;
}

export interface ScheduledCheckpointAdvance {
  nextItemKey: string | null;
  itemsDone: number;
  nowSec?: number;
  recoveryLeaseUntil?: number | null;
}

export type AbandonedCheckpointPreparation = {
  abandonedAttemptNo: number;
  recoveryAttemptNo: number;
  currentItemKey: string | null;
  currentDomainAttemptId: string | null;
};

export type ScheduledRecoveryBlocker =
  | "active-child-lease"
  | "active-recovery-lease"
  | "slot-heartbeat-active"
  | "slot-missing"
  | "slot-not-abandoned";

export type ScheduledRecoveryEligibilityCandidate = {
  scheduleKey: string;
  slotStartedAt: number;
  attemptNo: number;
  executionGeneration: number;
  state: "running" | "recovering" | "ready";
  queueHash: string;
  slotState: string | null;
  slotResultStatus: string | null;
  slotUpdatedAt: number | null;
  currentItemKey: string | null;
  currentDomainAttemptId: string | null;
  blockers: ScheduledRecoveryBlocker[];
  eligible: boolean;
};

export type ScheduledRecoveryEligibilityInspection = {
  observedAt: number;
  staleBefore: number;
  readyCheckpointCount: number;
  incompatibleCheckpointCount: number;
  eligibleCheckpointCount: number;
  candidates: ScheduledRecoveryEligibilityCandidate[];
};


interface ScheduledRecoveryEligibilityRow extends ScheduledCheckpointRow {
  slot_state: string | null;
  slot_result_status: string | null;
  slot_updated_at: number | null;
}

const CHECKPOINT_COLUMNS = [
  "schedule_key",
  "slot_started_at",
  "job",
  "attempt_no",
  "execution_generation",
  "invocation_id",
  "worker_version",
  "queue_hash",
  "state",
  "next_item_key",
  "current_item_key",
  "current_domain_attempt_id",
  "items_done",
  "items_total",
  "child_dispositions_json",
  "recovery_owner",
  "recovery_lease_until",
  "source_attempt_no",
  "error",
  "created_at",
  "updated_at",
  "completed_at",
].join(", ");

const ACTIVE_CHECKPOINT_STATES: readonly ScheduledCheckpointState[] = ["running", "recovering"];
const LIVE_RESERVE_SCHEDULE_KEY = "fourHourlyReserveSync";
const LIVE_RESERVE_CHECKPOINT_JOB = "sync-live-reserves";
const LIVE_RESERVE_SLOT_JOBS = flattenScheduledSlotPlanJobs(
  SCHEDULED_SLOT_PLANS.fourHourlyReserveSync,
);
// Derived from the slot plan: a hand-kept copy of the chain silently diverges
// from the registry the moment a chain is re-ordered.
const LIVE_RESERVE_CHILD_PREREQUISITES = getScheduledSlotPlanChainPrerequisites(
  SCHEDULED_SLOT_PLANS.fourHourlyReserveSync,
);
const QUARANTINE_REASON = "platform-abandoned-quarantine";
const PLATFORM_ABANDONED_ERROR = "scheduled invocation ended before terminal checkpoint";


function parseChildDispositions(value: string): Record<string, ScheduledChildDisposition> {
  // pharos-allow-fail-open: unreadable dispositions mark no child completed, so recovery reruns them
  const parsed = parseJsonObject(value) ?? {};
  return Object.fromEntries(
    Object.entries(parsed).filter((entry): entry is [string, ScheduledChildDisposition] =>
      typeof entry[0] === "string"
      && ScheduledChildDispositionSchema.safeParse(entry[1]).success
    ),
  );
}

function parseCohortGrading(value: string): LiveReserveCohortGrading | null {
  const state = parseJsonObject(value)?._reserveSyncGrading;
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  const fields = ["itemsDone", "synced", "failed", "persistenceFailed", "circuitSkipped", "attemptedCoins"] as const;
  const record = state as Record<string, unknown>;
  if (typeof record.complete !== "boolean"
    || fields.some((key) => !Number.isSafeInteger(record[key]) || (record[key] as number) < 0)) return null;
  const grading = record as unknown as LiveReserveCohortGrading;
  if (grading.persistenceFailed > grading.failed || grading.attemptedCoins > grading.itemsDone
    || grading.synced + grading.failed + grading.circuitSkipped !== grading.attemptedCoins) return null;
  return grading;
}

function checkpointChildState(checkpoint: ScheduledRecoveryCheckpoint): Record<string, unknown> {
  return { ...checkpoint.childDispositions,
    ...(checkpoint.cohortGrading ? { _reserveSyncGrading: checkpoint.cohortGrading } : {}) };
}

function mapCheckpointRow(row: ScheduledCheckpointRow): ScheduledRecoveryCheckpoint {
  const cohortGrading = parseCohortGrading(row.child_dispositions_json);
  return {
    scheduleKey: row.schedule_key,
    slotStartedAt: row.slot_started_at,
    job: row.job,
    attemptNo: row.attempt_no,
    executionGeneration: row.execution_generation,
    invocationId: row.invocation_id,
    workerVersion: row.worker_version,
    queueHash: row.queue_hash,
    state: row.state,
    nextItemKey: row.next_item_key,
    currentItemKey: row.current_item_key,
    currentDomainAttemptId: row.current_domain_attempt_id,
    itemsDone: row.items_done,
    itemsTotal: row.items_total,
    childDispositions: parseChildDispositions(row.child_dispositions_json),
    ...(cohortGrading ? { cohortGrading } : {}),
    recoveryOwner: row.recovery_owner,
    recoveryLeaseUntil: row.recovery_lease_until,
    sourceAttemptNo: row.source_attempt_no,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}


async function requireChanged(
  resultPromise: Promise<D1Result>,
  identity: ScheduledCheckpointIdentity,
): Promise<void> {
  const result = await resultPromise;
  if ((result.meta.changes ?? 0) !== 1) {
    throw new ScheduledCheckpointOwnershipLostError(identity);
  }
}

export async function beginLiveReserveCheckpoint(
  db: D1Database,
  input: BeginLiveReserveCheckpointInput,
  windowWait?: OverloadRetryOptions,
): Promise<ScheduledRecoveryCheckpoint> {
  const timestamp = input.nowSec ?? nowSec();
  const childDispositions = Object.fromEntries(
    LIVE_RESERVE_SLOT_JOBS.map((job) => [job, "not_started" as const]),
  );
  await runWithOverloadRetry(() =>
    db
      .prepare(
        `INSERT OR IGNORE INTO worker_scheduled_checkpoints (
           schedule_key, slot_started_at, job, attempt_no, execution_generation,
           invocation_id, worker_version, queue_hash, state, next_item_key,
           items_done, items_total, child_dispositions_json, created_at, updated_at
         ) VALUES (?, ?, ?, 1, 1, ?, ?, ?, 'running', ?, 0, ?, ?, ?, ?)`,
      )
      .bind(
        LIVE_RESERVE_SCHEDULE_KEY,
        input.slotStartedAt,
        LIVE_RESERVE_CHECKPOINT_JOB,
        input.invocationId,
        input.workerVersion ?? null,
        LIVE_RESERVE_QUEUE_HASH,
        SYNC_ORDERED_CONFIGURED_COINS[0]?.id ?? null,
        SYNC_ORDERED_CONFIGURED_COINS.length,
        JSON.stringify(childDispositions),
        timestamp,
        timestamp,
      )
      .run(),
    3, undefined, windowWait,
  );

  const checkpoint = await loadLiveReserveCheckpoint(db, {
    slotStartedAt: input.slotStartedAt,
    attemptNo: 1,
  });
  if (!checkpoint) {
    throw new Error(`failed to create live reserve checkpoint for ${LIVE_RESERVE_SCHEDULE_KEY}@${input.slotStartedAt}`);
  }
  if (checkpoint.invocationId !== input.invocationId || checkpoint.state !== "running") {
    throw new ScheduledCheckpointOwnershipLostError(checkpoint);
  }
  return checkpoint;
}

export async function loadLiveReserveCheckpoint(
  db: D1Database,
  input: { slotStartedAt: number; attemptNo: number },
): Promise<ScheduledRecoveryCheckpoint | null> {
  const row = await runWithOverloadRetry(() =>
    db
      .prepare(
        `SELECT ${CHECKPOINT_COLUMNS}
           FROM worker_scheduled_checkpoints
          WHERE schedule_key = ? AND slot_started_at = ? AND job = ? AND attempt_no = ?`,
      )
      .bind(
        LIVE_RESERVE_SCHEDULE_KEY,
        input.slotStartedAt,
        LIVE_RESERVE_CHECKPOINT_JOB,
        input.attemptNo,
      )
      .first<ScheduledCheckpointRow>(),
  );
  return row ? mapCheckpointRow(row) : null;
}

function buildScheduledCheckpointAdvanceStatement(
  db: D1Database,
  identity: ScheduledCheckpointIdentity,
  input: ScheduledCheckpointAdvance,
): D1PreparedStatement {
  const timestamp = input.nowSec ?? nowSec();
  return db
    .prepare(
      `UPDATE worker_scheduled_checkpoints
          SET next_item_key = ?, current_item_key = NULL, current_domain_attempt_id = NULL,
              items_done = ?, updated_at = ?,
              recovery_lease_until = COALESCE(?, recovery_lease_until)
        WHERE ${identityWhereSql()}
          AND state IN ('running', 'recovering')`,
    )
    .bind(
      input.nextItemKey,
      input.itemsDone,
      timestamp,
      input.recoveryLeaseUntil ?? null,
      ...identityBinds(identity),
    );
}

export async function advanceLiveReserveCheckpoint(
  db: D1Database,
  identity: ScheduledCheckpointIdentity,
  input: ScheduledCheckpointAdvance,
  windowWait?: OverloadRetryOptions,
): Promise<void> {
  await requireChanged(
    runWithOverloadRetry(() => buildScheduledCheckpointAdvanceStatement(db, identity, input).run(),
      3, undefined, windowWait),
    identity,
  );
}

/** Settlement is fenced to the exact owner and frontier; retries replace, never add counts. */
export async function setLiveReserveCheckpointCohortGrading(
  db: D1Database,
  identity: ScheduledCheckpointIdentity,
  grading: LiveReserveCohortGrading,
): Promise<void> {
  await requireChanged(runWithOverloadRetry(() => db.prepare(
    `UPDATE worker_scheduled_checkpoints
        SET child_dispositions_json = json_set(child_dispositions_json, '$._reserveSyncGrading', json(?))
      WHERE ${identityWhereSql()} AND state IN ('running', 'recovering') AND items_done = ?`,
  ).bind(JSON.stringify(grading), ...identityBinds(identity), grading.itemsDone).run()), identity);
}

export async function setLiveReserveCheckpointChildDisposition(
  db: D1Database,
  identity: ScheduledCheckpointIdentity,
  childJob: string,
  disposition: ScheduledChildDisposition,
  timestamp = nowSec(),
  windowWait?: OverloadRetryOptions,
): Promise<void> {
  const checkpoint = await loadLiveReserveCheckpoint(db, identity);
  if (!checkpoint || checkpoint.executionGeneration !== identity.executionGeneration || checkpoint.invocationId !== identity.invocationId) {
    throw new ScheduledCheckpointOwnershipLostError(identity);
  }
  // Chains in this slot run concurrently, so a read-modify-write of the whole
  // map would let one chain's disposition erase another's. Patch the single
  // child key inside the UPDATE instead.
  await requireChanged(
    runWithOverloadRetry(() =>
      db
        .prepare(
          `UPDATE worker_scheduled_checkpoints
              SET child_dispositions_json = json_set(child_dispositions_json, '$."' || ? || '"', ?),
                  updated_at = ?
            WHERE ${identityWhereSql()}
              AND state IN ('running', 'recovering')`,
        )
        .bind(childJob, disposition, timestamp, ...identityBinds(identity))
        .run(),
      3, undefined, windowWait,
    ),
    identity,
  );
}

/** Hand off a settled slice, preserving the one frontier and its domain fence.
 * The next claim replaces invocation_id; old writers cannot win the takeover.
 * Unlike crash reconciliation, an intentional handoff is not abandonment.
 *
 * The row keeps this attempt's token, because `ready` and a one-second clock
 * cannot say who wrote them. A lost acknowledgement whose token is found under
 * an already advanced checkpoint is `superseded`: a successor owns the frontier,
 * so the caller must not send a second handoff.
 */
export async function continueLiveReserveCheckpoint(
  db: D1Database,
  identity: ScheduledCheckpointIdentity,
  resealReason: string | null = null,
  windowWait?: OverloadRetryOptions,
): Promise<"ready" | "superseded"> {
  const timestamp = nowSec();
  const token = crypto.randomUUID();
  let outcome: "ready" | "superseded" = "ready";
  const committed = await runVerifiedCas(async () => (await db.prepare(
    `UPDATE worker_scheduled_checkpoints
        SET state = 'ready', recovery_owner = NULL, recovery_lease_until = NULL, updated_at = ?,
            error = ?,
            child_dispositions_json = json_set(CASE WHEN ? IS NULL THEN child_dispositions_json
              ELSE json_set(child_dispositions_json, '$."sync-live-reserves"', 'continuation_pending') END,
              '$._handoffToken', ?)
      WHERE ${identityWhereSql()}
        AND state IN ('running', 'recovering')
        AND (? IS NULL OR (error IS NULL AND items_done = items_total AND next_item_key IS NULL
          AND json_extract(child_dispositions_json, '$."sync-live-reserves"') = 'failed'))
        AND current_item_key IS NULL AND current_domain_attempt_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM json_each(child_dispositions_json) WHERE value = 'running')`,
  ).bind(timestamp, resealReason, resealReason, token, ...identityBinds(identity), resealReason).run())
    .meta.changes === 1, async () => {
    const row = await db.prepare(
      `SELECT state, invocation_id, recovery_owner,
              json_extract(child_dispositions_json, '$._handoffToken') = ? AS ours
         FROM worker_scheduled_checkpoints
        WHERE schedule_key = ? AND slot_started_at = ? AND job = ? AND attempt_no = ? AND execution_generation = ?`,
    ).bind(token, identity.scheduleKey, identity.slotStartedAt, identity.job, identity.attemptNo, identity.executionGeneration)
      .first<{ state: string; invocation_id: string; recovery_owner: string | null; ours: number | null }>();
    if (row?.ours !== 1) return false;
    if (row.state !== "ready" || row.invocation_id !== identity.invocationId) {
      outcome = "superseded";
      logWorkerEvent({
        scope: "lib", level: "warn", event: "reserve-checkpoint-handoff-superseded", status: "skipped_neutral",
        message: "Reserve handoff committed, but a successor already advanced the checkpoint",
        metadata: { reason: "reserve-checkpoint-handoff-superseded", ...identity,
          successorState: row.state, successorInvocationId: row.invocation_id, successorOwner: row.recovery_owner },
      });
    }
    return true;
  }, undefined, windowWait);
  if (!committed) throw new ScheduledCheckpointOwnershipLostError(identity);
  return outcome;
}

export async function finishLiveReserveCheckpoint(
  db: D1Database,
  identity: ScheduledCheckpointIdentity,
  input: { state: "completed" | "failed"; error?: string | null; nowSec?: number },
  windowWait?: OverloadRetryOptions,
): Promise<void> {
  const timestamp = input.nowSec ?? nowSec();
  const finished = await runVerifiedCas(
    async () => {
      const result = await db
        .prepare(
          `UPDATE worker_scheduled_checkpoints
              SET state = ?, error = ?, completed_at = ?, updated_at = ?,
                  current_item_key = NULL, current_domain_attempt_id = NULL,
                  recovery_owner = NULL, recovery_lease_until = NULL
            WHERE ${identityWhereSql()}
              AND state IN ('running', 'recovering')`,
        )
        .bind(input.state, input.error ?? null, timestamp, timestamp, ...identityBinds(identity))
        .run();
      return result.meta.changes === 1;
    },
    async () => {
      const row = await db.prepare(
        `SELECT state, error, completed_at FROM worker_scheduled_checkpoints WHERE ${identityWhereSql()}`,
      ).bind(...identityBinds(identity)).first<{ state: string; error: string | null; completed_at: number | null }>();
      return row?.state === input.state && row.error === (input.error ?? null) && row.completed_at === timestamp;
    },
    undefined, windowWait,
  );
  if (!finished) throw new ScheduledCheckpointOwnershipLostError(identity);
}

async function loadLatestActiveCheckpointForSlot(
  db: D1Database,
  slotStartedAt: number,
): Promise<ScheduledRecoveryCheckpoint | null> {
  const stateSql = ACTIVE_CHECKPOINT_STATES.map(() => "?").join(", ");
  const row = await runWithOverloadRetry(() =>
    db
      .prepare(
        `SELECT ${CHECKPOINT_COLUMNS}
           FROM worker_scheduled_checkpoints
          WHERE schedule_key = ? AND slot_started_at = ? AND job = ?
            AND state IN (${stateSql})
          ORDER BY attempt_no DESC
          LIMIT 1`,
      )
      .bind(LIVE_RESERVE_SCHEDULE_KEY, slotStartedAt, LIVE_RESERVE_CHECKPOINT_JOB, ...ACTIVE_CHECKPOINT_STATES)
      .first<ScheduledCheckpointRow>(),
  );
  return row ? mapCheckpointRow(row) : null;
}

async function loadCompletedCronJobsForSlot(
  db: D1Database,
  slotStartedAt: number,
): Promise<Set<string>> {
  const rows = await runWithOverloadRetry(() =>
    db
      .prepare(
        `SELECT job, status, metadata
           FROM cron_runs
          WHERE slot_started_at = ?
            AND job IN (${LIVE_RESERVE_SLOT_JOBS.map(() => "?").join(", ")})
          ORDER BY started_at DESC`,
      )
      .bind(slotStartedAt, ...LIVE_RESERVE_SLOT_JOBS)
      .all<{ job: string; status: string; metadata: string | null }>(),
  );
  const completed = new Set<string>();
  for (const row of rows.results ?? []) {
    if (row.status !== "ok" && row.status !== "degraded") continue;
    const metadata = parseJsonObject(row.metadata);
    if (metadata?.childDisposition === "not_started" || metadata?.childDisposition === "continuation_pending") continue;
    if (metadata?.runBudgetTruncated === true) continue;
    if (typeof metadata?.skippedReason === "string") continue;
    if (metadata?.reason === "stale-slot-reconciled") continue;
    completed.add(row.job);
  }
  return completed;
}

function buildReserveAttemptAbandonmentStatements(
  db: D1Database,
  checkpoint: ScheduledRecoveryCheckpoint,
  input: {
    timestamp: number;
    error: string;
    metadata: string;
    checkpointGuardSql: string;
    checkpointGuardBinds: readonly unknown[];
  },
): D1PreparedStatement[] {
  if (!checkpoint.currentItemKey || !checkpoint.currentDomainAttemptId) return [];
  const sharedBinds = [
    checkpoint.currentItemKey,
    checkpoint.currentDomainAttemptId,
    checkpoint.currentDomainAttemptId,
    ...input.checkpointGuardBinds,
  ];
  return [
    db
      .prepare(
        `INSERT OR IGNORE INTO reserve_sync_attempt_history (
           stablecoin_id, attempted_at, adapter_key, breaker_key, attempt_id,
           status, warnings, warning_count, last_error, metadata
         )
         SELECT stablecoin_id, COALESCE(last_attempted_at, ?), adapter_key, breaker_key,
                pending_attempt_id, 'error', NULL, 0, ?, ?
           FROM reserve_sync_state
          WHERE stablecoin_id = ?
            AND pending_attempt_id = ?
            AND last_attempt_id = ?
            AND ${input.checkpointGuardSql}`,
      )
      .bind(input.timestamp, input.error, input.metadata, ...sharedBinds),
    db
      .prepare(
        `UPDATE reserve_sync_state
            SET pending_attempt_id = NULL,
                last_status = 'error',
                last_error = ?,
                metadata = ?
          WHERE stablecoin_id = ?
            AND pending_attempt_id = ?
            AND last_attempt_id = ?
            AND ${input.checkpointGuardSql}`,
      )
      .bind(input.error, input.metadata, ...sharedBinds),
  ];
}

// Only a second interrupted domain attempt at this exact cohort frontier
// qualifies. A normal yield or a crash after a committed write is not a strike.
async function shouldQuarantineReserveItem(db: D1Database, checkpoint: ScheduledRecoveryCheckpoint): Promise<boolean> {
  const { currentItemKey, currentDomainAttemptId, itemsDone, itemsTotal } = checkpoint;
  if (!currentItemKey || !currentDomainAttemptId || checkpoint.attemptNo < 2
    || checkpoint.queueHash !== LIVE_RESERVE_QUEUE_HASH || itemsTotal !== SYNC_ORDERED_CONFIGURED_COINS.length
    || checkpoint.nextItemKey !== currentItemKey || SYNC_ORDERED_CONFIGURED_COINS[itemsDone]?.id !== currentItemKey) {
    return false;
  }
  const prior = await runWithOverloadRetry(() => db.prepare(
    `SELECT 1 FROM worker_scheduled_checkpoints c
       JOIN reserve_sync_attempt_history h ON h.stablecoin_id = c.current_item_key
        AND h.attempt_id = c.current_domain_attempt_id
       JOIN reserve_sync_state s ON s.stablecoin_id = c.current_item_key
      WHERE c.schedule_key = ? AND c.slot_started_at = ? AND c.job = ?
        AND c.queue_hash = ? AND c.attempt_no < ? AND c.state = 'platform_abandoned'
        AND c.items_done = ? AND c.current_item_key = ? AND c.current_domain_attempt_id <> ?
        AND h.status = 'error' AND h.last_error = ?
        AND s.pending_attempt_id = ? AND s.last_attempt_id = s.pending_attempt_id
      LIMIT 1`,
  ).bind(checkpoint.scheduleKey, checkpoint.slotStartedAt, checkpoint.job, checkpoint.queueHash,
    checkpoint.attemptNo, itemsDone, currentItemKey, currentDomainAttemptId, PLATFORM_ABANDONED_ERROR,
    currentDomainAttemptId).first());
  return prior != null;
}

async function prepareCheckpointAttemptForRecovery(
  db: D1Database,
  checkpoint: ScheduledRecoveryCheckpoint,
  timestamp: number,
): Promise<AbandonedCheckpointPreparation | null> {
  const completedJobs = await loadCompletedCronJobsForSlot(db, checkpoint.slotStartedAt);
  const abandonedChildDispositions = checkpointChildState(checkpoint);
  const recoveryChildDispositions = checkpointChildState(checkpoint);
  const queueExhausted = checkpoint.nextItemKey === null && checkpoint.itemsDone === checkpoint.itemsTotal;
  const preservedCompletedJobs = new Set<string>();
  for (const childJob of LIVE_RESERVE_SLOT_JOBS) {
    const prerequisites = LIVE_RESERVE_CHILD_PREREQUISITES[childJob];
    if (!prerequisites) {
      throw new Error(`Reserve slot job ${childJob} has no derived chain prerequisites`);
    }
    const childCompleted =
      completedJobs.has(childJob)
      || checkpoint.childDispositions[childJob] === "completed";
    const prerequisitesCompleted = prerequisites
      .every((prerequisite) => preservedCompletedJobs.has(prerequisite));
    const durableFrontierCompleted = childJob !== checkpoint.job || queueExhausted;
    if (prerequisitesCompleted && durableFrontierCompleted && childCompleted) {
      abandonedChildDispositions[childJob] = "completed";
      recoveryChildDispositions[childJob] = "completed";
      preservedCompletedJobs.add(childJob);
    } else {
      abandonedChildDispositions[childJob] = "platform_abandoned";
      recoveryChildDispositions[childJob] = childJob === checkpoint.job
        && (checkpoint.itemsDone > 0 || checkpoint.currentItemKey != null)
        ? "continuation_pending" : "not_started";
    }
  }

  const recoveryAttemptNo = checkpoint.attemptNo + 1;
  const recoveryGeneration = checkpoint.executionGeneration + 1;
  const recoveryInvocationId = [
    "recovery-pending",
    checkpoint.scheduleKey,
    checkpoint.slotStartedAt,
    checkpoint.job,
    recoveryAttemptNo,
  ].join(":");
  const quarantine = await shouldQuarantineReserveItem(db, checkpoint);
  const error = quarantine ? QUARANTINE_REASON : PLATFORM_ABANDONED_ERROR;
  const itemsDone = checkpoint.itemsDone + (quarantine ? 1 : 0);
  const recoveryNextItem = quarantine
    ? SYNC_ORDERED_CONFIGURED_COINS[itemsDone]?.id ?? null
    : checkpoint.currentItemKey ?? checkpoint.nextItemKey;
  if (quarantine) {
    const previous = checkpoint.cohortGrading;
    recoveryChildDispositions._reserveSyncGrading = {
      itemsDone,
      complete: checkpoint.itemsDone === 0 || (previous?.itemsDone === checkpoint.itemsDone && previous.complete),
      synced: previous?.synced ?? 0,
      failed: (previous?.failed ?? 0) + 1,
      persistenceFailed: previous?.persistenceFailed ?? 0,
      circuitSkipped: previous?.circuitSkipped ?? 0,
      attemptedCoins: (previous?.attemptedCoins ?? 0) + 1,
    } satisfies LiveReserveCohortGrading;
  }

  const checkpointAbandonedExistsSql = `EXISTS (
    SELECT 1
      FROM worker_scheduled_checkpoints
     WHERE ${identityWhereSql()}
       AND state = 'platform_abandoned'
       AND error = ?
       AND completed_at = ?
  )`;
  const checkpointAbandonedBinds = [
    ...identityBinds(checkpoint),
    error,
    timestamp,
  ];
  const abandonmentMetadata = JSON.stringify({
    reason: quarantine ? QUARANTINE_REASON : "platform-abandoned",
    failureCategory: "platform-abandoned",
    reconciledAt: timestamp,
  });
  const checkpointAbandonment = db
    .prepare(
      `UPDATE worker_scheduled_checkpoints
          SET state = 'platform_abandoned', error = ?, completed_at = ?, updated_at = ?,
              child_dispositions_json = ?, recovery_owner = NULL, recovery_lease_until = NULL
        WHERE ${identityWhereSql()}
          AND state IN ('running', 'recovering')
          AND current_item_key IS ? AND current_domain_attempt_id IS ? AND items_done = ?
          AND (? = 0 OR EXISTS (SELECT 1 FROM reserve_sync_state
            WHERE stablecoin_id = ? AND pending_attempt_id = ? AND last_attempt_id = pending_attempt_id))
          AND NOT EXISTS (SELECT 1 FROM reserve_continuation_executions queue_event
            WHERE queue_event.invocation_id = worker_scheduled_checkpoints.invocation_id
              AND queue_event.state IN ('running', 'reconciling'))`,
    )
    .bind(
      error,
      timestamp,
      timestamp,
      JSON.stringify(abandonedChildDispositions),
      ...identityBinds(checkpoint),
      checkpoint.currentItemKey, checkpoint.currentDomainAttemptId, checkpoint.itemsDone,
      Number(quarantine), checkpoint.currentItemKey, checkpoint.currentDomainAttemptId,
    );
  const readyAttemptCreation = db
    .prepare(
      `INSERT OR IGNORE INTO worker_scheduled_checkpoints (
         schedule_key, slot_started_at, job, attempt_no, execution_generation,
         invocation_id, worker_version, queue_hash, state, next_item_key,
         current_item_key, current_domain_attempt_id, items_done, items_total,
         child_dispositions_json, source_attempt_no, error, created_at, updated_at
       )
       SELECT schedule_key, slot_started_at, job, ?, ?, ?, worker_version, queue_hash,
              'ready', ?, NULL, ?, ?, items_total, ?, attempt_no, ?, ?, ?
         FROM worker_scheduled_checkpoints
        WHERE ${identityWhereSql()}
          AND state = 'platform_abandoned'`,
    )
    .bind(
      recoveryAttemptNo,
      recoveryGeneration,
      recoveryInvocationId,
      recoveryNextItem,
      quarantine ? null : checkpoint.currentDomainAttemptId,
      itemsDone,
      JSON.stringify(recoveryChildDispositions),
      checkpoint.error,
      timestamp,
      timestamp,
      ...identityBinds(checkpoint),
    );
  const results = await runWithOverloadRetry(() =>
    db.batch([
      checkpointAbandonment,
      ...buildReserveAttemptAbandonmentStatements(db, checkpoint, {
        timestamp,
        error,
        metadata: abandonmentMetadata,
        checkpointGuardSql: checkpointAbandonedExistsSql,
        checkpointGuardBinds: checkpointAbandonedBinds,
      }),
      readyAttemptCreation,
    ]),
  );
  if (((results[0] as D1Result | undefined)?.meta.changes ?? 0) !== 1) return null;

  if (quarantine) {
    logWorkerEvent({
      scope: "lib", level: "error", event: QUARANTINE_REASON, status: "error",
      message: "Two interrupted reserve attempts at the same coin. Resuming with the remaining cohort.",
      metadata: { reason: QUARANTINE_REASON, slotStartedAt: checkpoint.slotStartedAt,
        coinId: checkpoint.currentItemKey, attemptNo: checkpoint.attemptNo, recoveryNextItem },
    });
  }

  return {
    abandonedAttemptNo: checkpoint.attemptNo,
    recoveryAttemptNo,
    currentItemKey: checkpoint.currentItemKey,
    currentDomainAttemptId: checkpoint.currentDomainAttemptId,
  };
}

export async function prepareLiveReserveCheckpointRecoveryForSlot(
  db: D1Database,
  input: {
    slotStartedAt: number;
    nowSec?: number;
  },
): Promise<AbandonedCheckpointPreparation | null> {
  const timestamp = input.nowSec ?? nowSec();
  const checkpoint = await loadLatestActiveCheckpointForSlot(
    db,
    input.slotStartedAt,
  );
  if (!checkpoint) return null;
  return prepareCheckpointAttemptForRecovery(
    db,
    checkpoint,
    timestamp,
  );
}

export async function inspectLiveReserveCheckpointRecoveryEligibility(
  db: D1Database,
  input: {
    staleAfterSec: number;
    nowSec?: number;
    limit?: number;
  },
): Promise<ScheduledRecoveryEligibilityInspection> {
  const timestamp = input.nowSec ?? nowSec();
  const staleBefore = timestamp - Math.max(60, input.staleAfterSec);
  const limit = Math.max(1, Math.min(input.limit ?? 5, 25));
  const [rows, countsRow] = await Promise.all([
    runWithOverloadRetry(() =>
      db
        .prepare(
          `SELECT ${CHECKPOINT_COLUMNS.split(", ").map((column) => `c.${column}`).join(", ")},
                  s.state AS slot_state, s.result_status AS slot_result_status,
                  s.updated_at AS slot_updated_at
             FROM worker_scheduled_checkpoints c
             LEFT JOIN cron_slot_executions s
               ON s.slot_key = c.schedule_key
              AND s.slot_started_at = c.slot_started_at
            WHERE c.schedule_key = ? AND c.job = ?
              AND c.state IN ('running', 'recovering', 'ready')
              AND c.queue_hash = ?
            ORDER BY c.updated_at ASC, c.slot_started_at ASC, c.attempt_no DESC
            LIMIT ?`,
        )
        .bind(LIVE_RESERVE_SCHEDULE_KEY, LIVE_RESERVE_CHECKPOINT_JOB, LIVE_RESERVE_QUEUE_HASH, limit)
        .all<ScheduledRecoveryEligibilityRow>(),
    ),
    runWithOverloadRetry(() =>
      db
        .prepare(
          `SELECT
             SUM(CASE WHEN state = 'ready' AND queue_hash = ? THEN 1 ELSE 0 END) AS ready_count,
             SUM(CASE WHEN queue_hash <> ? THEN 1 ELSE 0 END) AS incompatible_count
             FROM worker_scheduled_checkpoints
            WHERE schedule_key = ? AND job = ?
              AND state IN ('running', 'recovering', 'ready')`,
        )
        .bind(
          LIVE_RESERVE_QUEUE_HASH,
          LIVE_RESERVE_QUEUE_HASH,
          LIVE_RESERVE_SCHEDULE_KEY,
          LIVE_RESERVE_CHECKPOINT_JOB,
        )
        .first<{ ready_count: number | null; incompatible_count: number | null }>(),
    ),
  ]);

  const candidates: ScheduledRecoveryEligibilityCandidate[] = [];
  for (const row of rows.results ?? []) {
    const checkpoint = mapCheckpointRow(row);
    const blockers: ScheduledRecoveryBlocker[] = [];
    if (checkpoint.state === "recovering" && (checkpoint.recoveryLeaseUntil ?? 0) >= timestamp) {
      blockers.push("active-recovery-lease");
    }
    if (checkpoint.state !== "ready") {
      if (!row.slot_state) {
        blockers.push("slot-missing");
      } else if (row.slot_state === "running" || row.slot_state === "reconciling") {
        if ((row.slot_updated_at ?? timestamp) >= staleBefore) blockers.push("slot-heartbeat-active");
      } else if (
        row.slot_state !== "finished"
        || (row.slot_result_status !== "error" && row.slot_result_status !== "degraded")
      ) {
        blockers.push("slot-not-abandoned");
      }
      if (
        !blockers.includes("slot-missing")
        && await hasActiveChildLeaseForScheduledSlot(db, checkpoint.scheduleKey, checkpoint.slotStartedAt, timestamp)
      ) {
        blockers.push("active-child-lease");
      }
    }
    candidates.push({
      scheduleKey: checkpoint.scheduleKey,
      slotStartedAt: checkpoint.slotStartedAt,
      attemptNo: checkpoint.attemptNo,
      executionGeneration: checkpoint.executionGeneration,
      state: checkpoint.state as "running" | "recovering" | "ready",
      queueHash: checkpoint.queueHash,
      slotState: row.slot_state,
      slotResultStatus: row.slot_result_status,
      slotUpdatedAt: row.slot_updated_at,
      currentItemKey: checkpoint.currentItemKey,
      currentDomainAttemptId: checkpoint.currentDomainAttemptId,
      blockers,
      eligible: blockers.length === 0,
    });
  }

  return {
    observedAt: timestamp,
    staleBefore,
    readyCheckpointCount: countsRow?.ready_count ?? 0,
    incompatibleCheckpointCount: countsRow?.incompatible_count ?? 0,
    eligibleCheckpointCount: candidates.filter((candidate) => candidate.eligible).length,
    candidates,
  };
}


/**
 * Retire incompatible historical frontiers only after a newer complete cohort
 * supersedes them in a finished slot, even if a sidecar degraded the slot result.
 * The transition and exact pending-attempt fence share a batch; neither an active
 * child lease nor a recovery claimant may be displaced.
 */
export async function retireSupersededLiveReserveCheckpoints(
  db: D1Database,
  timestamp = nowSec(),
): Promise<number> {
  const rows = await runWithOverloadRetry(() => db.prepare(
    `SELECT ${CHECKPOINT_COLUMNS}
       FROM worker_scheduled_checkpoints
      WHERE schedule_key = ? AND job = ? AND queue_hash <> ?
        AND state IN ('running', 'recovering', 'ready', 'platform_abandoned')
      ORDER BY CASE WHEN state IN ('ready', 'recovering') THEN 0 WHEN state = 'running' THEN 1 ELSE 2 END,
        slot_started_at ASC, attempt_no DESC LIMIT 25`,
  ).bind(LIVE_RESERVE_SCHEDULE_KEY, LIVE_RESERVE_CHECKPOINT_JOB, LIVE_RESERVE_QUEUE_HASH)
    .all<ScheduledCheckpointRow>());
  let retired = 0;
  for (const row of rows.results ?? []) {
    const checkpoint = mapCheckpointRow(row);
    const newer = await runWithOverloadRetry(() => db.prepare(
      `SELECT ${CHECKPOINT_COLUMNS.split(", ").map((column) => `newer.${column}`).join(", ")}
         FROM worker_scheduled_checkpoints newer
         JOIN cron_slot_executions slot
           ON slot.slot_key = newer.schedule_key AND slot.slot_started_at = newer.slot_started_at
        WHERE newer.schedule_key = ? AND newer.job = ? AND newer.slot_started_at > ?
          AND newer.queue_hash = ? AND newer.state = 'completed' AND newer.completed_at IS NOT NULL
          AND newer.next_item_key IS NULL AND newer.items_done = newer.items_total
          AND newer.items_total = ? AND slot.state = 'finished' AND slot.finished_at IS NOT NULL
        ORDER BY newer.slot_started_at DESC, newer.attempt_no DESC LIMIT 1`,
    ).bind(checkpoint.scheduleKey, checkpoint.job, checkpoint.slotStartedAt,
      LIVE_RESERVE_QUEUE_HASH, SYNC_ORDERED_CONFIGURED_COINS.length).first<ScheduledCheckpointRow>());
    if (!newer) continue;
    const supersededBy = {
      scheduleKey: newer.schedule_key, slotStartedAt: newer.slot_started_at, job: newer.job,
      attemptNo: newer.attempt_no, executionGeneration: newer.execution_generation,
      invocationId: newer.invocation_id, queueHash: newer.queue_hash,
    };
    const supersederJson = JSON.stringify(supersededBy);
    const reason = "checkpoint-superseded-by-newer-full-cohort";
    const guard = `EXISTS (
      SELECT 1 FROM worker_scheduled_checkpoints
       WHERE ${identityWhereSql()} AND state = 'failed' AND error = ? AND completed_at = ?
         AND superseded_by_json = ?
    )`;
    const statements = [
      db.prepare(`UPDATE worker_scheduled_checkpoints
        SET state = 'failed', error = ?, completed_at = ?, updated_at = ?,
            recovery_owner = NULL, recovery_lease_until = NULL, superseded_by_json = ?
        WHERE ${identityWhereSql()}
          AND state IN ('running', 'recovering', 'ready', 'platform_abandoned') AND queue_hash <> ?
          AND (recovery_lease_until IS NULL OR recovery_lease_until < ?)
          AND NOT EXISTS (
            SELECT 1 FROM cron_leases
             WHERE job IN (${LIVE_RESERVE_SLOT_JOBS.map(() => "?").join(", ")}) AND lease_until >= ?
          )
          AND NOT EXISTS (
            SELECT 1 FROM cron_slot_executions
             WHERE slot_key = ? AND slot_started_at = ?
               AND state IN ('running', 'reconciling') AND updated_at >= ?
          )
          AND EXISTS (
            SELECT 1 FROM worker_scheduled_checkpoints newer
            JOIN cron_slot_executions slot
              ON slot.slot_key = newer.schedule_key AND slot.slot_started_at = newer.slot_started_at
            WHERE newer.schedule_key = ? AND newer.slot_started_at = ? AND newer.job = ?
              AND newer.attempt_no = ? AND newer.execution_generation = ? AND newer.invocation_id = ?
              AND newer.slot_started_at > ?
              AND newer.queue_hash = ? AND newer.state = 'completed' AND newer.completed_at IS NOT NULL
              AND newer.next_item_key IS NULL AND newer.items_done = newer.items_total
              AND newer.items_total = ? AND slot.state = 'finished' AND slot.finished_at IS NOT NULL
          )`).bind(
        reason, timestamp, timestamp, supersederJson, ...identityBinds(checkpoint), LIVE_RESERVE_QUEUE_HASH,
        timestamp, ...LIVE_RESERVE_SLOT_JOBS, timestamp,
        checkpoint.scheduleKey, checkpoint.slotStartedAt, timestamp - 120,
        ...identityBinds(supersededBy), checkpoint.slotStartedAt, LIVE_RESERVE_QUEUE_HASH,
        SYNC_ORDERED_CONFIGURED_COINS.length,
      ),
      ...buildReserveAttemptAbandonmentStatements(db, {
        ...checkpoint,
        currentItemKey: checkpoint.currentItemKey ?? checkpoint.nextItemKey,
      }, {
        timestamp, error: reason,
        metadata: JSON.stringify({ reason, failureCategory: "checkpoint-superseded", supersedingQueueHash: LIVE_RESERVE_QUEUE_HASH, supersededBy, reconciledAt: timestamp }),
        checkpointGuardSql: guard,
        checkpointGuardBinds: [...identityBinds(checkpoint), reason, timestamp, supersederJson],
      }),
    ];
    const results = await runWithOverloadRetry(() => db.batch(statements));
    retired += results[0]?.meta.changes ?? 0;
  }
  return retired;
}

export async function prepareEligibleLiveReserveCheckpointRecoveries(
  db: D1Database,
  input: {
    staleAfterSec: number;
    nowSec?: number;
    limit?: number;
  },
): Promise<{
  inspection: ScheduledRecoveryEligibilityInspection;
  prepared: AbandonedCheckpointPreparation[];
}> {
  const inspection = await inspectLiveReserveCheckpointRecoveryEligibility(db, input);
  const prepared: AbandonedCheckpointPreparation[] = [];
  for (const candidate of inspection.candidates) {
    if (!candidate.eligible || candidate.state === "ready") continue;
    const result = await prepareLiveReserveCheckpointRecoveryForSlot(db, {
      slotStartedAt: candidate.slotStartedAt,
      nowSec: inspection.observedAt,
    });
    if (result) prepared.push(result);
  }
  return { inspection, prepared };
}

async function requeueExpiredRecoveries(
  db: D1Database,
  timestamp: number,
): Promise<void> {
  const rows = await runWithOverloadRetry(() =>
    db
      .prepare(
        `SELECT ${CHECKPOINT_COLUMNS}
           FROM worker_scheduled_checkpoints
          WHERE schedule_key = ? AND job = ?
            AND state = 'recovering' AND recovery_lease_until < ?
            AND queue_hash = ?
          ORDER BY updated_at ASC
          LIMIT 5`,
      )
      .bind(
        LIVE_RESERVE_SCHEDULE_KEY,
        LIVE_RESERVE_CHECKPOINT_JOB,
        timestamp,
        LIVE_RESERVE_QUEUE_HASH,
      )
      .all<ScheduledCheckpointRow>(),
  );
  for (const row of rows.results ?? []) {
    await prepareCheckpointAttemptForRecovery(
      db,
      mapCheckpointRow(row),
      timestamp,
    );
  }
}

export type LiveReserveRecoveryClaim =
  | { disposition: "claimed"; checkpoint: ScheduledRecoveryCheckpoint }
  | { disposition: "none" }
  | { disposition: "priority"; producerPriority: ReserveProducerPriority };

export async function claimNextLiveReserveCheckpointRecovery(
  db: D1Database,
  input: {
    owner: string;
    leaseSec: number;
    nowSec?: number;
  },
): Promise<LiveReserveRecoveryClaim> {
  const timestamp = input.nowSec ?? nowSec();
  const priority = await getReserveProducerPriority(db, timestamp);
  if (priority) return { disposition: "priority", producerPriority: priority };
  await requeueExpiredRecoveries(db, timestamp);
  const rows = await runWithOverloadRetry(() =>
    db
      .prepare(
        `SELECT ${CHECKPOINT_COLUMNS}
           FROM worker_scheduled_checkpoints
          WHERE schedule_key = ? AND job = ? AND state = 'ready'
            AND queue_hash = ?
          ORDER BY updated_at ASC, slot_started_at ASC
          LIMIT 5`,
      )
      .bind(LIVE_RESERVE_SCHEDULE_KEY, LIVE_RESERVE_CHECKPOINT_JOB, LIVE_RESERVE_QUEUE_HASH)
      .all<ScheduledCheckpointRow>(),
  );

  for (const row of rows.results ?? []) {
    const checkpoint = mapCheckpointRow(row);
    if (checkpoint.queueHash !== LIVE_RESERVE_QUEUE_HASH) continue;
    const leaseUntil = timestamp + Math.max(60, input.leaseSec);
    const admission = reserveRecoveryAdmissionSql(input.nowSec == null ? undefined : String(Math.floor(input.nowSec)));
    const result = await runWithOverloadRetry(() =>
      db
        .prepare(
          `UPDATE worker_scheduled_checkpoints
              SET state = 'recovering', invocation_id = ?, recovery_owner = ?,
                  recovery_lease_until = ?, updated_at = ?
            WHERE schedule_key = ? AND slot_started_at = ? AND job = ? AND attempt_no = ?
              AND execution_generation = ? AND invocation_id = ? AND state = 'ready'
              AND NOT EXISTS (SELECT 1 FROM reserve_continuation_executions queue_event
                WHERE queue_event.invocation_id = worker_scheduled_checkpoints.invocation_id
                  AND queue_event.state IN ('running', 'reconciling'))
              AND NOT EXISTS (SELECT 1 FROM cron_slot_executions executing_slot
                WHERE executing_slot.invocation_id = worker_scheduled_checkpoints.invocation_id
                  AND executing_slot.state IN ('running', 'reconciling'))
              AND ${admission.sql}`,
        )
        .bind(
          input.owner,
          input.owner,
          leaseUntil,
          timestamp,
          checkpoint.scheduleKey,
          checkpoint.slotStartedAt,
          checkpoint.job,
          checkpoint.attemptNo,
          checkpoint.executionGeneration,
          checkpoint.invocationId,
          ...admission.binds,
        )
        .run(),
    );
    if ((result.meta.changes ?? 0) !== 1) {
      // The claim replaces invocation_id. Read back the resulting owner/lease,
      // not the producer identity scanned before a possibly committed retry.
      const current = await loadLiveReserveCheckpoint(db, checkpoint);
      if (current?.scheduleKey === checkpoint.scheduleKey
        && current.slotStartedAt === checkpoint.slotStartedAt
        && current.job === checkpoint.job
        && current.attemptNo === checkpoint.attemptNo
        && current.executionGeneration === checkpoint.executionGeneration
        && current.state === "recovering"
        && current.invocationId === input.owner
        && current.recoveryOwner === input.owner
        && current.recoveryLeaseUntil === leaseUntil
        && leaseUntil > (input.nowSec ?? nowSec())) {
        return { disposition: "claimed", checkpoint: current };
      }
      const priority = await getReserveProducerPriority(db, input.nowSec);
      if (priority) return { disposition: "priority", producerPriority: priority };
      continue;
    }
    return { disposition: "claimed", checkpoint: {
      ...checkpoint,
      state: "recovering",
      invocationId: input.owner,
      recoveryOwner: input.owner,
      recoveryLeaseUntil: leaseUntil,
      updatedAt: timestamp,
    } };
  }
  const finalPriority = await getReserveProducerPriority(db, input.nowSec);
  return finalPriority ? { disposition: "priority", producerPriority: finalPriority } : { disposition: "none" };
}

export type LiveReserveRecoveryClaimRelease = {
  disposition: "released" | "not-owned" | "already-started";
};

/** Return an untouched replay to the ready queue without creating another attempt. */
export async function releaseUnstartedLiveReserveRecoveryClaim(
  db: D1Database,
  claimedCheckpoint: ScheduledRecoveryCheckpoint,
): Promise<LiveReserveRecoveryClaimRelease> {
  if (
    claimedCheckpoint.scheduleKey !== LIVE_RESERVE_SCHEDULE_KEY
    || claimedCheckpoint.job !== LIVE_RESERVE_CHECKPOINT_JOB
    || claimedCheckpoint.state !== "recovering"
    || !claimedCheckpoint.recoveryOwner
    || claimedCheckpoint.recoveryOwner !== claimedCheckpoint.invocationId
  ) return { disposition: "not-owned" };
  if (
    claimedCheckpoint.currentItemKey !== null
    || Object.values(claimedCheckpoint.childDispositions).some(
      (disposition) => disposition !== "not_started" && disposition !== "completed" && disposition !== "continuation_pending",
    )
  ) return { disposition: "already-started" };

  const result = await runWithOverloadRetry(() => db.prepare(
    `UPDATE worker_scheduled_checkpoints
        SET state = 'ready', recovery_owner = NULL, recovery_lease_until = NULL, updated_at = ?
      WHERE ${identityWhereSql()}
        AND state = 'recovering' AND recovery_owner = ? AND recovery_lease_until IS ?
        AND queue_hash = ? AND next_item_key IS ?
        AND current_item_key IS NULL AND current_domain_attempt_id IS ?
        AND items_done = ? AND items_total = ?
        AND json_remove(child_dispositions_json, '$._handoffToken') = json(?)
        AND source_attempt_no IS ? AND updated_at = ? AND completed_at IS NULL`,
  ).bind(
    nowSec(),
    ...identityBinds(claimedCheckpoint),
    claimedCheckpoint.recoveryOwner,
    claimedCheckpoint.recoveryLeaseUntil,
    claimedCheckpoint.queueHash,
    claimedCheckpoint.nextItemKey,
    // Prepared rows retain the abandoned domain attempt as a fence, not a start marker.
    claimedCheckpoint.currentDomainAttemptId,
    claimedCheckpoint.itemsDone,
    claimedCheckpoint.itemsTotal,
    JSON.stringify(checkpointChildState(claimedCheckpoint)),
    claimedCheckpoint.sourceAttemptNo,
    claimedCheckpoint.updatedAt,
  ).run());
  if ((result.meta.changes ?? 0) === 1) return { disposition: "released" };

  const current = await loadLiveReserveCheckpoint(db, claimedCheckpoint);
  if (
    current?.state === "recovering"
    && current.executionGeneration === claimedCheckpoint.executionGeneration
    && current.invocationId === claimedCheckpoint.invocationId
    && current.recoveryOwner === claimedCheckpoint.recoveryOwner
    && (
      current.currentItemKey !== null
      || Object.entries(current.childDispositions).some(([job, disposition]) =>
        disposition !== "not_started" && disposition !== claimedCheckpoint.childDispositions[job]
      )
    )
  ) return { disposition: "already-started" };
  return { disposition: "not-owned" };
}
