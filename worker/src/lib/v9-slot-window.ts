import {
  getCronSlotStartedAtForSchedule,
  getCronSlotStartedAtForTrigger,
  V9_PUBLICATION_SECOND_CHANCE,
} from "@shared/lib/cron-jobs";
import { resolveScheduledSlotPolicy } from "./scheduled-slot-policy";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { rethrowIfAborted, sleepWithSignal, throwIfAborted } from "./abort";
import {
  runCronWithLease,
} from "./cron-lease-primitives";
import {
  runWithOverloadRetry,
} from "./d1-overload-retry";
import { SAFETY_SCORE_V9_CACHE_KEYS } from "./safety-score-v9/publication-cache-keys";
import type { CronResult } from "./cron-logger";
import { V9_PUBLIC_MATERIALIZATION_CACHE_KEY, V9_PUBLIC_REPRESENTATION_VERSION } from "@shared/types/report-cards-v9-materialization";

// Both selection and recovery require an exact census and matching fragment byte lengths.
export const V9_PUBLIC_MATERIALIZATION_CENSUS_SQL = `
  (SELECT count(*) = json_array_length(pub.manifest, '$.fragments')
      AND min(ordinal) = 0 AND max(ordinal) = count(*) - 1 AND min(typeof(ordinal) = 'integer')
      AND sum(CASE WHEN typeof(ordinal) = 'integer' AND ordinal >= 0
        THEN length(CAST(body AS BLOB)) IS json_extract(pub.manifest, '$.fragments[' || ordinal || '].bytes')
        ELSE 0 END) = count(*)
    FROM safety_score_public_fragments
    WHERE generation_id = pub.generation_id AND projection_version = pub.projection_version
      AND payload_sha256 = pub.payload_sha256)
  AND NOT EXISTS (SELECT 1 FROM safety_score_site_manifests s
    WHERE s.generation_id = pub.generation_id AND s.projection_version = pub.projection_version
      AND s.payload_sha256 = pub.payload_sha256 AND (
        CASE WHEN NOT json_valid(s.manifest) THEN 1 ELSE
        json_extract(s.manifest, '$.representationKey') IS NOT s.representation_key
        OR json_extract(s.manifest, '$.safetyScoreIdentity', '$.version', '$.payloadSha256', '$.candidateId',
          '$.factSetDigest', '$.resultDigest', '$.publishedAtSec', '$.asOfSec', '$.encoding')
          IS NOT json_extract(pub.manifest, '$.safetyScoreIdentity', '$.version', '$.payloadSha256', '$.candidateId',
          '$.factSetDigest', '$.resultDigest', '$.publishedAtSec', '$.asOfSec', '$.encoding')
        OR (SELECT count(*) = json_array_length(s.manifest, '$.fragments')
              AND min(ordinal) = 0 AND max(ordinal) = count(*) - 1 AND min(typeof(ordinal) = 'integer')
              AND sum(CASE WHEN typeof(f.ordinal) = 'integer' AND f.ordinal >= 0
                THEN length(CAST(f.body AS BLOB)) IS json_extract(s.manifest, '$.fragments[' || f.ordinal || '].bytes')
                ELSE 0 END) = count(*)
            FROM safety_score_site_fragments f
            WHERE f.generation_id = s.generation_id AND f.projection_version = s.projection_version
              AND f.payload_sha256 = s.payload_sha256 AND f.representation_key = s.representation_key) IS NOT 1 END))`;

// Canonical JSON order matches stableJsonStringifyV1 for the ASCII site keys.
// The primary key supports this ordered lookup without scanning other generations.
export const V9_SITE_DIGESTS_SQL = `(SELECT json_group_object(representation_key, digest) FROM (
  SELECT representation_key, CASE WHEN json_valid(manifest) THEN json_extract(manifest, '$.sha256') END AS digest
  FROM safety_score_site_manifests
  WHERE generation_id = pub.generation_id AND projection_version = pub.projection_version
    AND payload_sha256 = pub.payload_sha256 ORDER BY representation_key))`;

/** Slot election and the post-lease recheck must agree, without loading the evaluator. */
export function readV9MaterializationState(db: D1Database) {
  return db.prepare(`SELECT p.updated_at AS published_at,
    json_extract(p.value, '$.identity.publicationGenerationId') AS generation_id,
    json_extract(p.value, '$.payloadSha256') AS payload_sha256,
    CASE WHEN (c.value IS NULL OR NOT (
      json_extract(c.value, '$.publicationGenerationId') IS json_extract(p.value, '$.identity.publicationGenerationId')
      AND json_extract(c.value, '$.payloadSha256') IS json_extract(p.value, '$.payloadSha256')
      AND json_extract(c.value, '$.projectionVersion') IS ?
    ))
      AND json_extract(m.value, '$.publicationGenerationId') = json_extract(p.value, '$.identity.publicationGenerationId')
      AND json_extract(m.value, '$.payloadSha256') = json_extract(p.value, '$.payloadSha256')
      AND json_extract(m.value, '$.projectionVersion') = ?
      AND json_extract(m.value, '$.publishedAtSec') = p.updated_at
      AND EXISTS (SELECT 1 FROM safety_score_public_manifests pub
        WHERE pub.generation_id = json_extract(m.value, '$.publicationGenerationId')
          AND pub.projection_version = json_extract(m.value, '$.projectionVersion')
          AND pub.payload_sha256 = json_extract(m.value, '$.payloadSha256') AND pub.retired_at IS NULL
          AND CASE WHEN json_valid(pub.manifest) THEN
          json_extract(pub.manifest, '$.safetyScoreIdentity.publicationGenerationId') = pub.generation_id
          AND json_extract(pub.manifest, '$.payloadSha256') = pub.payload_sha256
          AND json_extract(pub.manifest, '$.version') = pub.projection_version
          AND json_extract(pub.manifest, '$.publishedAtSec') = p.updated_at
          AND (SELECT count(*) FROM safety_score_site_manifests s
            WHERE s.generation_id = pub.generation_id AND s.projection_version = pub.projection_version
              AND s.payload_sha256 = pub.payload_sha256 AND s.retired_at IS NULL) = json_extract(m.value, '$.siteRepresentationCount')
          AND json_extract(pub.manifest, '$.sha256') = json_extract(m.value, '$.sha256')
          AND ${V9_PUBLIC_MATERIALIZATION_CENSUS_SQL}
          AND ${V9_SITE_DIGESTS_SQL} = json_extract(m.value, '$.siteDigests') END) THEN 0 ELSE 1 END AS pending,
    CASE WHEN json_extract(f.value, '$.publicationGenerationId') = json_extract(p.value, '$.identity.publicationGenerationId')
      THEN 1 ELSE 0 END AS failed
    FROM cache p LEFT JOIN cache m ON m.key = ? AND json_valid(m.value) LEFT JOIN cache f ON f.key = ? AND json_valid(f.value) LEFT JOIN cache c ON c.key = ? AND json_valid(c.value) WHERE p.key = ?`)
    .bind(
      V9_PUBLIC_REPRESENTATION_VERSION,
      V9_PUBLIC_REPRESENTATION_VERSION,
      V9_PUBLIC_MATERIALIZATION_CACHE_KEY,
      SAFETY_SCORE_V9_CACHE_KEYS.publicMaterializationFailure,
      SAFETY_SCORE_V9_CACHE_KEYS.publicMaterializationCorrupt,
      SAFETY_SCORE_V9_CACHE_KEYS.publication,
    )
    .first<{ published_at: number; generation_id: string; payload_sha256: string; pending: number; failed: number }>();
}

interface CoreSlotRow {
  state: string;
  result_status: string | null;
  worker_version: string | null;
}

interface StablecoinsPublicationRow {
  published_at: number;
}

interface ActiveV9SlotRow {
  slot_key: string;
  slot_started_at: number;
  state: string;
  updated_at: number;
}

export interface V9SlotWindowOptions {
  db: D1Database;
  scheduledTimeMs: number | null;
  slotStartedAt: number;
  workerVersion: string | null;
  signal?: AbortSignal;
  deadlineOffsetMs: number;
  minimumRemainingMs: number;
  lane: string;
  currentSlotKey: string;
  /** Skip neutrally while this core window's V9 publication slot is still due. */
  yieldToV9Publication?: boolean;
  /** The :52 second chance: skip neutrally once this hour has an accepted publication. */
  v9PublicationSecondChance?: boolean;
  /** Recover accepted bytes under the same lease/window instead of compiling again. */
  onV9PublicationAlreadyAccepted?: (signal: AbortSignal, window: V9ExecutionWindow) => Promise<CronResult>;
}

export type V9SecondChanceIntent =
  | { kind: "compute"; publicationGenerationId: string | null }
  | { kind: "materialize"; publicationGenerationId: string };

export interface V9ExecutionWindow {
  secondChance?: V9SecondChanceIntent;
  slotStartedAtSec: number;
  deadlineMs: number;
  minimumRemainingMs: number;
}

interface V9MemoryLaneRow {
  lease_until: number;
}

export const V9_MEMORY_LANE_LEASE_KEY =
  "worker-memory-lane:safety-score-v9";
const V9_MEMORY_LANE_POLL_MS = 1_000;
const V9_MEMORY_LANE_TTL_MARGIN_SEC = 30;

export const V9_EXECUTION_WINDOW_POLICY = {
  // 10s usable publisher floor plus its 15s persistence/settlement reserve.
  publication: { deadlineOffsetMs: 3 * 60_000, minimumRemainingMs: 25_000 },
  supplyAttribution: { deadlineOffsetMs: 3 * 60_000, minimumRemainingMs: 60_000 },
} as const;

/** The pre-quarter clamp applies equally to admission and capture provenance. */
export function getV9ExecutionDeadlineMs(scheduledTimeMs: number, deadlineOffsetMs: number): number {
  const nextCoreSlotStartedAt = Math.floor(scheduledTimeMs / 900_000) * 900 + 900;
  return Math.min(scheduledTimeMs + deadlineOffsetMs, nextCoreSlotStartedAt * 1_000);
}

function neutralSkip(
  reason: string,
  metadata: Record<string, unknown>,
): CronResult {
  return {
    status: "skipped_neutral",
    itemCount: 0,
    metadata: JSON.stringify({ reason, ...metadata }),
    productivity: {
      productive: false,
      reason,
    },
  };
}

function degradedAdmission(
  reason: string,
  metadata: Record<string, unknown>,
): CronResult {
  return {
    status: "degraded",
    itemCount: 0,
    metadata: JSON.stringify({ reason, ...metadata }),
    productivity: {
      productive: false,
      reason,
    },
  };
}

async function hasActiveV9MemoryLane(
  db: D1Database,
): Promise<boolean> {
  const nowSec = Math.floor(Date.now() / 1_000);
  const row = await runWithOverloadRetry(() =>
    db
      .prepare(
        `SELECT lease_until
           FROM cron_leases
          WHERE job = ?
            AND lease_until >= ?`,
      )
      .bind(V9_MEMORY_LANE_LEASE_KEY, nowSec)
      .first<V9MemoryLaneRow>(),
  );
  return row != null;
}

/**
 * The publication-evidence join deliberately ignores `worker_version`: a
 * deploy routinely lands between the quarter-hourly core slot finishing and
 * the next V9 lane trigger, and requiring the publishing Worker to still be
 * the current one turned every such deploy into a false
 * `v9-core-slot-not-ready` skip. The freshness guarantee is carried entirely
 * by the slot-window bounds plus the live-cache join — the row must be a
 * published `sync-stablecoins` generation from this slot that is still the
 * current `stablecoins` cache generation — so a stale or no-write run cannot
 * match regardless of which Worker version wrote it.
 */
export async function loadMatchingCoreStablecoinsPublishedAt(
  db: D1Database,
  coreSlotStartedAt: number,
  signal?: AbortSignal,
): Promise<number | null> {
  const nextCoreSlotStartedAt = coreSlotStartedAt + 15 * 60;
  const row = await runWithOverloadRetry(() =>
    db
      .prepare(
        `SELECT publication.published_at
           FROM surface_publication_generations publication
           JOIN cache stablecoins_cache
             ON stablecoins_cache.key = 'stablecoins'
            AND stablecoins_cache.updated_at = publication.published_at
          WHERE publication.surface = 'stablecoins'
            AND publication.state = 'published'
            AND publication.producer_schedule_key = 'quarterHourly'
            AND publication.producer_job = 'sync-stablecoins'
            AND publication.artifact_cache_key = 'stablecoins'
            AND publication.started_at >= ?
            AND publication.started_at < ?
            AND publication.published_at >= ?
            AND publication.published_at < ?
          ORDER BY publication.started_at DESC
          LIMIT 1`,
      )
      .bind(
        coreSlotStartedAt,
        nextCoreSlotStartedAt,
        coreSlotStartedAt,
        nextCoreSlotStartedAt,
      )
      .first<StablecoinsPublicationRow>(),
    3, signal);
  return row?.published_at ?? null;
}

export const V9_PUBLICATION_HEALTH_CACHE_KEY = SAFETY_SCORE_V9_CACHE_KEYS.publicationHealth;

/**
 * Accepted clock of a publication accepted since the top of this second-chance
 * slot's hour, or null. Accepted clocks are scoring clocks, never later than
 * the run that published them, so every earlier hour's publication (including
 * the previous :52) falls before the boundary. A :22 run that could only admit
 * a previous-hour capture is therefore retried with the fresher :46 capture.
 * Read failures throw; callers must not treat them as "nothing accepted".
 */
export async function loadV9PublicationHourAcceptedAtSec(
  db: D1Database,
  secondChanceSlotStartedAt: number,
  signal?: AbortSignal,
): Promise<number | null> {
  const hourStartedAt = secondChanceSlotStartedAt - V9_PUBLICATION_SECOND_CHANCE.offsetSec;
  const row = await runWithOverloadRetry(() =>
    db
      .prepare(
        `SELECT json_extract(value, '$.acceptedAtSec') AS accepted_at
           FROM cache
          WHERE key = ?`,
      )
      .bind(V9_PUBLICATION_HEALTH_CACHE_KEY)
      .first<{ accepted_at: number | null }>(),
    3, signal);
  const acceptedAtSec = row?.accepted_at;
  return typeof acceptedAtSec === "number" && Number.isSafeInteger(acceptedAtSec)
    && acceptedAtSec >= hourStartedAt && acceptedAtSec <= secondChanceSlotStartedAt ? acceptedAtSec : null;
}

/**
 * The publisher and supply attribution share one memory lane, and a late
 * publication trigger (:22/:52) can land on attribution's :23/:53 start; the
 * first to claim the lease wins and the other skips. Losing an attribution run
 * costs one 15-minute refresh, losing a publication costs a public Safety
 * Score slot, so attribution yields while this core window's publication slot
 * has no finished row (or while an ADR-26 Queue evaluation run for the slot —
 * including a `:22`-seeded chain resumed at `:52` — remains `active`) and its
 * execution window is still open. The :52 second chance counts only while its
 * hour still lacks an accepted publication.
 */
async function loadDueV9PublicationSlot(
  db: D1Database,
  scheduledTimeMs: number,
  coreSlotStartedAt: number,
): Promise<{ slotStartedAt: number; state: string | null; deadlineMs: number } | null> {
  let slotStartedAt = getCronSlotStartedAtForSchedule("v9PublicationOffset", scheduledTimeMs);
  const secondChance = slotStartedAt < coreSlotStartedAt;
  if (secondChance) {
    slotStartedAt = getCronSlotStartedAtForTrigger(
      "v9PublicationOffset", V9_PUBLICATION_SECOND_CHANCE.trigger, scheduledTimeMs,
    );
  }
  const deadlineMs = getV9ExecutionDeadlineMs(
    slotStartedAt * 1_000, V9_EXECUTION_WINDOW_POLICY.publication.deadlineOffsetMs,
  );
  if (slotStartedAt < coreSlotStartedAt || Date.now() >= deadlineMs) return null;
  if (secondChance && await loadV9PublicationHourAcceptedAtSec(db, slotStartedAt) != null) return null;
  const slotMatch = secondChance
    ? "r.slot_started_at BETWEEN cse.slot_started_at - 1800 AND cse.slot_started_at"
    : "r.slot_started_at = cse.slot_started_at";
  const sql = `SELECT cse.state AS state,
              (SELECT r.stage
                 FROM v9_eval_runs r
                WHERE r.schedule_key = cse.slot_key
                  AND ${slotMatch}
                  AND r.state = 'active'
                ORDER BY r.created_at DESC, r.run_id DESC
                LIMIT 1) AS active_queue_stage
         FROM cron_slot_executions cse
        WHERE cse.slot_key = 'v9PublicationOffset'
          AND cse.slot_started_at = ?`;
  const row = await runWithOverloadRetry(() =>
    db
      .prepare(sql)
      .bind(slotStartedAt)
      .first<{ state: string; active_queue_stage?: string | null }>(),
  );
  if (row?.state === "finished" && !row.active_queue_stage) return null;
  return {
    slotStartedAt,
    state: row?.active_queue_stage ? `queue:${row.active_queue_stage}` : (row?.state ?? null),
    deadlineMs,
  };
}

/**
 * Keeps later scheduled triggers from loading their runner graphs while a
 * memory-intensive V9 slot owns the shared Worker heap lane.
 */
export async function waitForV9MemoryLaneRelease(
  db: D1Database,
  signal?: AbortSignal,
): Promise<void> {
  while (await hasActiveV9MemoryLane(db)) {
    await sleepWithSignal(V9_MEMORY_LANE_POLL_MS, signal);
  }
}

/** The fixed-input producer's job lease (`runCronWithLease` keys slot tasks by job name). */
const V9_INPUT_CAPTURE_LEASE_JOB = "prepare-safety-score-v9-input";
const V9_INPUT_CAPTURE_SETTLE_POLL_MS = 2_000;
/**
 * Compile time kept after a capture wait: the wait never runs past
 * `deadlineMs - V9_INPUT_CAPTURE_SETTLE_COMPILE_RESERVE_MS` (60 s of the 3-minute :22/:52 window).
 */
const V9_INPUT_CAPTURE_SETTLE_COMPILE_RESERVE_MS = 2 * 60_000;

export type V9InputCaptureSettle =
  | { status: "idle" | "settled" | "still-active"; waitedMs: number }
  | { status: "unknown"; waitedMs: number; code: string };

/**
 * The publisher reads the committed fixed input once. When `prepare-safety-score-v9-input` still holds its
 * lease (the :46 capture runs after a long `sync-dex-liquidity` and can commit seconds after the :52 second
 * chance starts), wait for it to release inside the compile reserve so the fresher capture is read instead of
 * extending a hold by a publication cycle. A D1 lease read, no fetch. Never fails the publisher: a capture
 * still running at the budget, or an unreadable lease, proceeds on the committed input as before.
 */
export async function waitForInFlightV9InputCapture(
  db: D1Database,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<V9InputCaptureSettle> {
  const startedAt = Date.now();
  const waitUntilMs = deadlineMs - V9_INPUT_CAPTURE_SETTLE_COMPILE_RESERVE_MS;
  let observedActive = false;
  while (true) {
    throwIfAborted(signal);
    let active: boolean;
    try {
      const row = await runWithOverloadRetry(() =>
        db.prepare(`SELECT lease_until FROM cron_leases WHERE job = ? AND lease_until >= ?`)
          .bind(V9_INPUT_CAPTURE_LEASE_JOB, Math.floor(Date.now() / 1_000))
          .first<{ lease_until: number }>(), 3, signal);
      active = row != null;
    } catch (error) {
      rethrowIfAborted(error, signal);
      return { status: "unknown", waitedMs: Date.now() - startedAt, code: error instanceof Error ? error.name : "Error" };
    }
    const waitedMs = Date.now() - startedAt;
    if (!active) return { status: observedActive ? "settled" : "idle", waitedMs };
    observedActive = true;
    const sleepMs = Math.min(V9_INPUT_CAPTURE_SETTLE_POLL_MS, waitUntilMs - Date.now());
    if (sleepMs <= 0) return { status: "still-active", waitedMs };
    await sleepWithSignal(sleepMs, signal);
  }
}

/**
 * Admits canonical V9 work only after the matching public quarter-hour slot
 * has completed on the active Worker version, or when the durable publication
 * ledger proves that this slot's `sync-stablecoins` run published the current
 * stablecoins cache generation (whichever Worker version wrote it), and while
 * an absolute pre-quarter execution window remains. This keeps an isolated
 * parent-slot terminal-row failure — or a deploy landing between the core slot
 * and this trigger — from starving V9 without allowing a stale/no-write
 * stablecoin run through. The shared V9 lane lease serializes V9 work and
 * keeps later triggers from loading their job graphs. A prior active
 * invocation of the same V9 schedule lane still fails closed, while unrelated
 * scheduled slots cannot suppress canonical publication.
 */
export async function runV9AfterCoreWithinWindow(
  options: V9SlotWindowOptions,
  run: (signal: AbortSignal, window: V9ExecutionWindow) => Promise<CronResult>,
): Promise<CronResult> {
  const scheduledTimeMs =
    options.scheduledTimeMs ?? options.slotStartedAt * 1_000;
  const scheduledTimeSec = Math.floor(scheduledTimeMs / 1_000);
  const coreSlotStartedAt = Math.floor(scheduledTimeSec / 900) * 900;
  const deadlineMs = getV9ExecutionDeadlineMs(scheduledTimeMs, options.deadlineOffsetMs);
  const effectiveWindowMs = Math.max(0, deadlineMs - scheduledTimeMs);
  const initialRemainingMs = deadlineMs - Date.now();

  if (initialRemainingMs < options.minimumRemainingMs) {
    return neutralSkip("v9-slot-window-too-short", {
      lane: options.lane,
      coreSlotStartedAt,
      remainingMs: Math.max(0, initialRemainingMs),
      minimumRemainingMs: options.minimumRemainingMs,
    });
  }

  if (!options.workerVersion?.trim()) {
    return degradedAdmission("v9-worker-version-unavailable", {
      lane: options.lane,
      coreSlotStartedAt,
    });
  }
  const workerVersion = options.workerVersion;

  let secondChance: V9SecondChanceIntent | undefined;
  if (options.v9PublicationSecondChance) {
    let acceptedAtSec: number | null;
    secondChance = { kind: "compute", publicationGenerationId: null };
    try {
      acceptedAtSec = await loadV9PublicationHourAcceptedAtSec(options.db, options.slotStartedAt, options.signal);
      if (options.onV9PublicationAlreadyAccepted) {
        const recovery = await readV9MaterializationState(options.db);
        if (recovery) {
          if (!recovery.generation_id) throw new Error("Missing V9 recovery generation");
          secondChance = {
            kind: recovery.pending === 1 && (acceptedAtSec !== null || recovery.failed === 0) ? "materialize" : "compute",
            publicationGenerationId: recovery.generation_id,
          };
        }
      }
    } catch (error) {
      if (options.signal?.aborted) throw error;
      return degradedAdmission("v9-publication-second-chance-unknown", {
        lane: options.lane,
        coreSlotStartedAt,
        code: error instanceof Error ? error.name : "Error",
      });
    }
    if (acceptedAtSec != null && secondChance?.kind === "compute") {
      return neutralSkip("v9-publication-hourly-already-accepted", {
        lane: options.lane,
        coreSlotStartedAt,
        acceptedAtSec,
      });
    }
  }
  const recoverAcceptedPublication = secondChance?.kind === "materialize";

  if (options.yieldToV9Publication) {
    let duePublication: Awaited<ReturnType<typeof loadDueV9PublicationSlot>>;
    try {
      duePublication = await loadDueV9PublicationSlot(options.db, scheduledTimeMs, coreSlotStartedAt);
    } catch (error) {
      return degradedAdmission("v9-publication-priority-unknown", {
        lane: options.lane,
        coreSlotStartedAt,
        code: error instanceof Error ? error.name : "Error",
      });
    }
    if (duePublication) {
      return neutralSkip("v9-publication-priority", {
        lane: options.lane,
        coreSlotStartedAt,
        publicationSlotStartedAt: duePublication.slotStartedAt,
        publicationSlotState: duePublication.state,
        publicationDeadlineMs: duePublication.deadlineMs,
      });
    }
  }

  const timeout = createTimeoutSignal({
    timeoutMs: initialRemainingMs,
    timeoutReason: new DOMException(
      `${options.lane} exceeded its pre-quarter execution window`,
      "TimeoutError",
    ),
    parentSignal: options.signal,
  });
  try {
    const laneLease = await runCronWithLease(
      options.db,
      V9_MEMORY_LANE_LEASE_KEY,
      async ({ signal }) => {
        const coreSlot = recoverAcceptedPublication ? null : await options.db
          .prepare(
            `SELECT state, result_status, worker_version
               FROM cron_slot_executions
              WHERE slot_key = 'quarterHourly'
                AND slot_started_at = ?`,
          )
          .bind(coreSlotStartedAt)
          .first<CoreSlotRow>();

        let coreStablecoinsPublicationMatched = false;
        try {
          coreStablecoinsPublicationMatched =
            !recoverAcceptedPublication && (await loadMatchingCoreStablecoinsPublishedAt(
              options.db,
              coreSlotStartedAt,
              signal,
            )) != null;
        } catch (error) {
          return degradedAdmission(
            "v9-core-publication-evidence-unavailable",
            {
              lane: options.lane,
              coreSlotStartedAt,
              code: error instanceof Error ? error.name : "Error",
            },
          );
        }
        const degradedCorePublicationMatched =
          coreSlot?.state === "finished" &&
          coreSlot.result_status === "degraded" &&
          coreSlot.worker_version === workerVersion &&
          coreStablecoinsPublicationMatched;
        const coreSlotReady =
          coreSlot?.state === "finished" &&
          coreSlot.result_status === "ok" &&
          coreSlot.worker_version === workerVersion;

        if (
          !recoverAcceptedPublication && !coreSlotReady &&
          !coreStablecoinsPublicationMatched
        ) {
          return neutralSkip("v9-core-slot-not-ready", {
            lane: options.lane,
            coreSlotStartedAt,
            coreState: coreSlot?.state ?? null,
            coreResultStatus: coreSlot?.result_status ?? null,
            coreWorkerVersion: coreSlot?.worker_version ?? null,
            expectedWorkerVersion: workerVersion,
            coreStablecoinsPublicationMatched,
            degradedCorePublicationMatched,
          });
        }

        const activeV9Slot = await options.db
          .prepare(
            `SELECT slot_key, slot_started_at, state, updated_at
               FROM cron_slot_executions
              WHERE slot_key = ?
                AND slot_started_at != ?
                AND state IN ('running', 'reconciling')
                AND updated_at >= ?
              ORDER BY updated_at DESC
              LIMIT 1`,
          )
          .bind(
            options.currentSlotKey,
            options.slotStartedAt,
            Math.floor(Date.now() / 1000) - resolveScheduledSlotPolicy(options.currentSlotKey).slotSilenceSec,
          )
          .first<ActiveV9SlotRow>();
        if (activeV9Slot) {
          return neutralSkip("v9-competing-slot-active", {
            lane: options.lane,
            coreSlotStartedAt,
            competingSlotKey: activeV9Slot.slot_key,
            competingSlotStartedAt: activeV9Slot.slot_started_at,
            competingSlotState: activeV9Slot.state,
            competingSlotUpdatedAt: activeV9Slot.updated_at,
          });
        }

        const remainingMs = deadlineMs - Date.now();
        if (remainingMs < options.minimumRemainingMs) {
          return neutralSkip("v9-slot-window-too-short", {
            lane: options.lane,
            coreSlotStartedAt,
            remainingMs: Math.max(0, remainingMs),
            minimumRemainingMs: options.minimumRemainingMs,
          });
        }

        const execute = recoverAcceptedPublication ? options.onV9PublicationAlreadyAccepted! : run;
        return execute(signal, {
          ...(secondChance ? { secondChance } : {}),
          slotStartedAtSec: options.slotStartedAt,
          deadlineMs,
          minimumRemainingMs: options.minimumRemainingMs,
        });
      },
      {
        abortSignal: timeout.signal,
        // Contention skips neutrally: waiting attribution could occupy the
        // publisher's inherited pre-quarter execution window.
        ttlSec:
          Math.ceil(effectiveWindowMs / 1_000) +
          V9_MEMORY_LANE_TTL_MARGIN_SEC,
        heartbeatSec: 15,
      },
    );
    if (laneLease.status === "skipped_locked") {
      return neutralSkip("v9-memory-lane-active", {
        lane: options.lane,
        coreSlotStartedAt,
      });
    }
    if (laneLease.result === undefined) {
      throw new Error(`${options.lane} lease completed without a result`);
    }
    return laneLease.result;
  } finally {
    timeout.dispose();
  }
}
