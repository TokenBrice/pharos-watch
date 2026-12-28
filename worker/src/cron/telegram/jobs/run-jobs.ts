import {
  TELEGRAM_FANOUT_MAX_PAGES_PER_RUN,
  TELEGRAM_FANOUT_PAGE_CHATS,
} from "@shared/lib/telegram-delivery-policy";
import { batchExecute, executeAtomicBatch } from "../../../lib/db";
import { D1_BATCH_SIZE } from "../../../lib/constants";
import { classifyTelegramLogError, logTelegramEvent } from "../../../telegram/common/log";
import {
  buildTelegramDeliveryInsertStatements,
  telegramPlanningTable,
  type TelegramDeliveryInput,
  type TelegramJobRow,
} from "../../../telegram/delivery/jobs";
import { getTelegramJobKindHandler } from "./registry";
import { CLEAR_JOB_MESSAGE_TEXT_SQL } from "../../../telegram/delivery/job-sweep";
import { applyTelegramChatCap } from "../rollup/chat-cap";
import { TelegramPresetFanoutError } from "../dispatch/telegram-preset-subscriber-store";

/** Live kinds subject to the per-chat cap at plan time (roll-ups and batches are not). */
const CAPPED_KINDS: ReadonlySet<string> = new Set(["alert", "freeze"]);

/**
 * Delivery rows per atomic batch: 6 rows per insert statement (15 binds each),
 * plus at most one overflow statement per 16 rows and the cursor advance, stays
 * under D1's 100-statement batch.
 */
const MAX_ROWS_PER_BATCH = 420;

const PLANNING_JOB_COLUMNS = "job_id, kind, payload_json, state, cursor, planned_count, created_at, expires_at, completed_at, error";
const PLANNING_TABLES = ["telegram_jobs", "telegram_reference_alert_plans"] as const;
const OPEN_PLANNING_JOB_SQL = `SELECT ${PLANNING_JOB_COLUMNS} FROM (
     SELECT ${PLANNING_JOB_COLUMNS} FROM telegram_jobs WHERE state IN ('planning', 'ready') AND state = 'planning'
     UNION ALL SELECT ${PLANNING_JOB_COLUMNS} FROM telegram_reference_alert_plans WHERE state = 'planning'
   ) WHERE 1 = 1`;

export interface TelegramFanoutResult {
  pages: number;
  deliveriesPlanned: number;
  pending: number;
  byJob: Map<string, { kind: TelegramJobRow["kind"]; pending: number; duplicates: number; pages: number; failed: boolean }>;
  suppressedDuplicate: number;
  jobsReady: number;
  jobsFailedClosed: number;
  /** Fail-closed alert pages attributed to the preset loader's failure mode. */
  presetQueryFailures: number;
  presetResolutionFailures: number;
  jobsCancelled: number;
  /** Rows held back by the per-chat cap (reported in the next roll-up). */
  cappedRows: number;
}

/** Chat-id-ordered slices of whole chats, each small enough for one batch. */
function sliceDeliveriesByChat(deliveries: readonly TelegramDeliveryInput[]): TelegramDeliveryInput[][] {
  const sorted = [...deliveries].sort((a, b) =>
    a.chatId < b.chatId ? -1 : a.chatId > b.chatId ? 1 : (a.seq ?? 0) - (b.seq ?? 0));
  const slices: TelegramDeliveryInput[][] = [[]];
  for (let index = 0; index < sorted.length;) {
    const chatId = sorted[index]!.chatId;
    let end = index;
    while (end < sorted.length && sorted[end]!.chatId === chatId) end += 1;
    const current = slices[slices.length - 1]!;
    if (current.length > 0 && current.length + (end - index) > MAX_ROWS_PER_BATCH) slices.push([]);
    slices[slices.length - 1]!.push(...sorted.slice(index, end));
    index = end;
  }
  return slices;
}

function parsePayload(job: TelegramJobRow): unknown {
  return JSON.parse(job.payload_json) as unknown;
}

/**
 * Advance `planning` jobs one page at a time. Each page inserts its rows and
 * advances the job cursor in one atomic batch, so a crash replays at most one
 * page and the UNIQUE (job, chat, seq) key ignores the replayed rows.
 */
export async function fanOutPlanningTelegramJobs(
  db: D1Database,
  nowSec: number,
  options: { signal?: AbortSignal; softDeadlineAtMs?: number | null; maxPages?: number } = {},
): Promise<TelegramFanoutResult> {
  const result: TelegramFanoutResult = {
    pages: 0,
    deliveriesPlanned: 0,
    pending: 0,
    byJob: new Map(),
    suppressedDuplicate: 0,
    jobsReady: 0,
    jobsFailedClosed: 0,
    presetQueryFailures: 0,
    presetResolutionFailures: 0,
    jobsCancelled: 0,
    cappedRows: 0,
  };
  if (options.signal?.aborted) return result;
  result.jobsCancelled += await batchExecute(db, PLANNING_TABLES.map((table) =>
    db.prepare(
      // SAFETY: table is a static planning table name.
      `UPDATE ${table} SET state = 'cancelled', completed_at = ?, error = COALESCE(error, 'expired_while_planning'),
          payload_json = ${CLEAR_JOB_MESSAGE_TEXT_SQL}
        WHERE state IN ('planning', 'ready') AND state = 'planning' AND expires_at <= ?`,
    ).bind(nowSec, nowSec)), { signal: options.signal });

  const maxPages = options.maxPages ?? TELEGRAM_FANOUT_MAX_PAGES_PER_RUN;

  // One resident job at a time, FIFO by (created_at, job_id). The frontier
  // is invocation-local: a failed or cancelled job is passed this run and
  // retried by the next one, never re-selected here. The redundant `IN`
  // matches idx_telegram_jobs_open's partial predicate so SQLite uses it.
  let frontier: { createdAt: number; jobId: string } | null = null;
  // Deferred so an early return on the page budget or deadline still cancels
  // every unbuildable job seen this run; only an abort drops them.
  const unbuildableCancellations: D1PreparedStatement[] = [];
  let threw = false;
  try {
    while (result.pages < maxPages) {
      if (options.signal?.aborted) return result;
      if (options.softDeadlineAtMs != null && Date.now() >= options.softDeadlineAtMs) return result;
      const job: TelegramJobRow | null = await (frontier == null
        ? db.prepare(`${OPEN_PLANNING_JOB_SQL} ORDER BY created_at ASC, job_id ASC LIMIT 1`)
        : db.prepare(`${OPEN_PLANNING_JOB_SQL} AND (created_at, job_id) > (?, ?) ORDER BY created_at ASC, job_id ASC LIMIT 1`)
          .bind(frontier.createdAt, frontier.jobId)
      ).first<TelegramJobRow>();
      if (!job) break;
      frontier = { createdAt: Number(job.created_at), jobId: job.job_id };
      const table = telegramPlanningTable(job.job_id);
      const handler = getTelegramJobKindHandler(job.kind);
      if (!handler?.buildPage) {
        unbuildableCancellations.push(db.prepare(
          // SAFETY: telegramPlanningTable returns only literal table names.
          `UPDATE ${table} SET state = 'cancelled', completed_at = ?, error = 'no_fanout_builder',
              payload_json = ${CLEAR_JOB_MESSAGE_TEXT_SQL}
            WHERE job_id = ? AND state = 'planning'`,
        ).bind(nowSec, job.job_id));
        continue;
      }
      const counts = { kind: job.kind, pending: 0, duplicates: 0, pages: 0, failed: false };
      result.byJob.set(job.job_id, counts);
      let cursor = job.cursor;
      let plannedCount = Number(job.planned_count);
      const failClosed = async (error: unknown) => {
        // Fail closed: keep the job planning (retried next run; cancelled at expiry).
        counts.failed = true;
        result.jobsFailedClosed += 1;
        if (error instanceof TelegramPresetFanoutError) {
          if (error.mode === "query") result.presetQueryFailures += 1;
          else result.presetResolutionFailures += 1;
        }
        const failureMark =
          // SAFETY: telegramPlanningTable returns only literal table names.
          await db.prepare(`UPDATE ${table} SET error = ? WHERE job_id = ? AND state = 'planning'`)
            .bind(classifyTelegramLogError(error), job.job_id).run();
        logTelegramEvent({
          level: "warn",
          message: "telegram job fan-out page failed closed",
          action: "telegram-job-fanout",
          module: "telegram-job-runner",
          sourceType: job.kind,
          errorClass: classifyTelegramLogError(error),
          ...((failureMark.meta.changes ?? 0) === 0 ? { reason: "job-left-planning" } : {}),
        });
      };
      let payload: unknown;
      try {
        payload = parsePayload(job);
      } catch (error) {
        await failClosed(error);
        continue;
      }
      pages: while (result.pages < maxPages) {
        if (options.signal?.aborted) return result;
        if (options.softDeadlineAtMs != null && Date.now() >= options.softDeadlineAtMs) return result;
        try {
          const page = await handler.buildPage({
            db,
            job,
            payload,
            cursor,
            nowSec,
            limit: TELEGRAM_FANOUT_PAGE_CHATS,
            signal: options.signal,
          });
          result.pages += 1;
          const slices = sliceDeliveriesByChat(page.deliveries);
          for (const [index, slice] of slices.entries()) {
            const last = index === slices.length - 1;
            // Slices end on a chat boundary in chat-id order, so an intermediate
            // cursor never skips a chat that has not been written yet.
            const sliceCursor = last ? page.nextCursor : slice[slice.length - 1]!.chatId;
            // Per-chat cap: rows over the cap become roll-up overflow entries in the same batch.
            const capped = CAPPED_KINDS.has(job.kind)
              ? await applyTelegramChatCap(db, { jobId: job.job_id, nowSec, deliveries: slice })
              : { admitted: slice, overflowStatements: [] as D1PreparedStatement[] };
            const inserts = buildTelegramDeliveryInsertStatements(
              db,
              { jobId: job.job_id, kind: job.kind, expiresAt: job.expires_at },
              capped.admitted,
              nowSec,
            );
            if (inserts.length + capped.overflowStatements.length + 1 > D1_BATCH_SIZE) {
              throw new RangeError(`Telegram fan-out slice for ${job.job_id} exceeds one atomic batch`);
            }
            const nextState = last && page.nextCursor == null ? "ready" : "planning";
            // The last page leaves every delivery row carrying its own chunk, so
            // the job payload's message text is scrubbed in the same atomic batch.
            const clearMessageText = nextState === "ready" ? `, payload_json = ${CLEAR_JOB_MESSAGE_TEXT_SQL}` : "";
            const advance = db.prepare(
              // SAFETY: telegramPlanningTable returns only literal table names.
              `UPDATE ${table}
                  SET cursor = ?, planned_count = ?, state = ?, error = NULL${clearMessageText}
                WHERE job_id = ? AND state = 'planning' AND cursor IS ?`,
            ).bind(
              sliceCursor,
              plannedCount + capped.admitted.length,
              nextState,
              job.job_id,
              cursor,
            );
            const results = await executeAtomicBatch(
              db,
              [...inserts, ...capped.overflowStatements, advance],
              { returnResults: true },
            );
            if (Number(results[results.length - 1]?.meta?.changes ?? 0) === 0) {
              // Another run advanced this job first; its rows are already in place.
              break pages;
            }
            plannedCount += capped.admitted.length;
            result.cappedRows += slice.length - capped.admitted.length;
            result.deliveriesPlanned += capped.admitted.length;
            if (last) counts.pages += 1;
            // Insert statements return the state of each row actually written.
            for (const insert of results.slice(0, inserts.length)) {
              for (const row of (insert.results ?? []) as Array<{ state?: string }>) {
                if (row.state === "suppressed_duplicate") {
                  result.suppressedDuplicate += 1;
                  counts.duplicates += 1;
                } else if (row.state === "pending") {
                  result.pending += 1;
                  counts.pending += 1;
                }
              }
            }
            cursor = sliceCursor;
          }
          if (cursor == null) {
            result.jobsReady += 1;
            break;
          }
        } catch (error) {
          await failClosed(error);
          break;
        }
      }
    }
  } catch (error) {
    threw = true;
    throw error;
  } finally {
    if (unbuildableCancellations.length > 0 && !options.signal?.aborted) {
      if (threw) {
        try {
          result.jobsCancelled += await batchExecute(db, unbuildableCancellations, { signal: options.signal });
        } catch {
          // Preserve the primary exception from the try block.
        }
      } else {
        result.jobsCancelled += await batchExecute(db, unbuildableCancellations, { signal: options.signal });
      }
    }
  }
  return result;
}
