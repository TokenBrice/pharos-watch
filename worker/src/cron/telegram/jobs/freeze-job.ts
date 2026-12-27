import { TELEGRAM_ALERT_POLICY, TELEGRAM_ALERT_TTL_SEC } from "@shared/lib/telegram-delivery-policy";
import { runWithOverloadRetry } from "../../../lib/d1-overload-retry";
import { TELEGRAM_DISPATCH_SOFT_DEADLINE_MS } from "../../../telegram/common/constants";
import { telegramPlanningOptions, type TelegramPlanningOptions } from "../dispatch/dispatch-telegram-state";
import { chunkArray, executeAtomicBatch } from "../../../lib/db";
import { D1_BATCH_SIZE } from "../../../lib/constants";
import { getCache, prepareCacheUpsert, setCache } from "../../../lib/db-cache";
import {
  buildAlertReplyMarkup,
  formatConsolidatedMessage,
  resolveAlertLinkPreviewOptions,
  splitMessage,
  type FreezeAlert,
} from "../../../telegram/common/alerts-formatting";
import { buildTelegramJobStatements, type TelegramDeliveryInput } from "../../../telegram/delivery/jobs";
import { emptyAlerts } from "../dispatch/dispatch-telegram-routing";
import { loadFreshFreezeAlerts } from "../freeze/telegram-alert-freeze";
import type { TelegramJobKindHandler, TelegramJobPageContext } from "../../../telegram/delivery/job-handler";
import { buildTelegramChangeLogStatements, freezeAlertsToChangeLogEntries } from "../rollup/change-log";

/** Same cursor key as the legacy outbox, so cutover neither replays nor skips Tape rows. */
export const FREEZE_CURSOR_KEY = "alert:freeze-tape-cursor";

export interface FreezeJobDetection {
  state: "stale" | "seeded" | "queued" | "idle";
  observed: number;
  jobsCreated: number;
  jobIds: string[];
  skippedNoAudience: number;
  /** Below the real-time threshold (or unknown amount): written to the change log for the hourly batch. */
  belowRealtimeThreshold: FreezeAlert[];
  droppedUnparsed: number;
}

/**
 * Real-time freeze alerts: destroy events, and freeze/unfreeze events whose
 * at-event amount is known and at least the policy threshold. An unknown
 * amount is never treated as large (R1); everything else is batch input.
 */
function isRealtimeFreezeAlert(event: FreezeAlert): boolean {
  if (event.eventType === "destroy") return true;
  return event.amountUsdAtEvent != null &&
    event.amountUsdAtEvent >= TELEGRAM_ALERT_POLICY.freeze.realtimeMinAmountUsd;
}

async function loadFreezeAudienceScope(db: D1Database, nowSec: number, options: TelegramPlanningOptions) {
  const [globalRow, stablecoinRows] = await Promise.all([
    runWithOverloadRetry(() => db.prepare(
      `SELECT 1 AS present FROM telegram_subscribers
        WHERE global_alert_freeze = 1
          AND (alert_snooze_until_ts IS NULL OR alert_snooze_until_ts <= ?)
        LIMIT 1`,
    ).bind(nowSec).first<{ present: number }>(), 3, options.signal, options),
    runWithOverloadRetry(() => db.prepare(
      `SELECT DISTINCT sub.stablecoin_id
         FROM telegram_subscriptions sub
         JOIN telegram_subscribers s ON s.chat_id = sub.chat_id
        WHERE sub.alert_freeze = 1
          AND (s.alert_snooze_until_ts IS NULL OR s.alert_snooze_until_ts <= ?)
          AND (sub.alert_snooze_until_ts IS NULL OR sub.alert_snooze_until_ts <= ?)`,
    ).bind(nowSec, nowSec).all<{ stablecoin_id: string }>(), 3, options.signal, options),
  ]);
  return {
    hasGlobalAudience: globalRow != null,
    stablecoinIds: new Set((stablecoinRows.results ?? []).map((row) => row.stablecoin_id)),
  };
}

/**
 * Tape freeze events after the cache cursor become one `freeze:<tapeEventId>`
 * job each. Jobs and the cursor advance commit in one batch; an event with no
 * possible audience is cursor-advanced without a job (no historical alerts for
 * later subscribers).
 */
export async function detectTelegramFreezeJobs(db: D1Database, nowSec: number, options: TelegramPlanningOptions = {}): Promise<FreezeJobDetection> {
  const empty = { observed: 0, jobsCreated: 0, jobIds: [], skippedNoAudience: 0, belowRealtimeThreshold: [], droppedUnparsed: 0 };
  const cached = await getCache(db, FREEZE_CURSOR_KEY, options.signal, undefined, options);
  const cursor = cached && /^\d+$/.test(cached.value) ? Number(cached.value) : null;
  const loaded = await loadFreshFreezeAlerts(db, cursor, nowSec, options);
  if (loaded.state === "stale") return { state: "stale", ...empty };
  if (loaded.state === "unseeded") {
    if (loaded.cursor != null) await setCache(db, FREEZE_CURSOR_KEY, String(loaded.cursor), options.signal, options);
    return { state: "seeded", ...empty };
  }

  const audience = await loadFreezeAudienceScope(db, nowSec, options);
  const statements: D1PreparedStatement[] = [];
  const belowRealtimeThreshold: FreezeAlert[] = [];
  let skippedNoAudience = 0;
  const jobIds: string[] = [];
  for (const event of loaded.alerts) {
    if (!isRealtimeFreezeAlert(event)) {
      belowRealtimeThreshold.push(event);
      continue;
    }
    if (!audience.hasGlobalAudience && !audience.stablecoinIds.has(event.stablecoinId)) {
      skippedNoAudience += 1;
      continue;
    }
    const jobId = `freeze:${event.tapeEventId}`;
    jobIds.push(jobId);
    statements.push(...await buildTelegramJobStatements(db, {
      jobId,
      kind: "freeze",
      payload: event,
      createdAt: nowSec,
      expiresAt: nowSec + TELEGRAM_ALERT_TTL_SEC.freeze,
    }));
  }
  statements.push(...buildTelegramChangeLogStatements(db, freezeAlertsToChangeLogEntries(belowRealtimeThreshold, nowSec)));
  // A burst can exceed one D1 batch. Job and change-log inserts are INSERT OR
  // IGNORE, so they commit in bounded chunks and the cursor advance rides in the
  // last one with any poison-row hold cleanup: a crash retains retries and
  // replays inserts as no-ops, without skipping unwritten jobs/change-log rows.
  if (loaded.cursor != null) {
    statements.push(prepareCacheUpsert(db, { key: FREEZE_CURSOR_KEY, value: String(loaded.cursor), updatedAt: nowSec }));
  }
  const chunks = chunkArray(statements, D1_BATCH_SIZE - (loaded.holdCleanup ? 1 : 0));
  if (loaded.holdCleanup) chunks[chunks.length - 1]!.push(loaded.holdCleanup);
  for (const chunk of chunks) {
    await executeAtomicBatch(db, chunk, options);
  }
  return {
    state: jobIds.length > 0 ? "queued" : "idle",
    observed: loaded.alerts.length,
    jobsCreated: jobIds.length,
    jobIds,
    skippedNoAudience,
    belowRealtimeThreshold,
    droppedUnparsed: loaded.droppedUnparsed ?? 0,
  };
}

/** Source suppression wins until the send boundary: retracted claims cancel queued rows. */
export async function cancelRetractedFreezeDeliveries(db: D1Database, nowSec: number, options: TelegramPlanningOptions = {}): Promise<number> {
  // Strip the job prefix instead of prefixing every tape event id, so each
  // candidate is one idx_tape_event_id seek rather than a tape_events scan
  // (14.7M rows read in one minute on 2026-11-04 with freeze jobs planning).
  const retractedJobPredicate = `substr(%JOB%, 1, 7) = 'freeze:' AND EXISTS (
    SELECT 1 FROM tape_events AS t
      LEFT JOIN blacklist_events AS b ON t.source_table = 'blacklist_events' AND b.id = t.source_row_id
     WHERE t.event_id = substr(%JOB%, 8)
       AND (t.suppressed_at IS NOT NULL OR b.suppression_reason IS NOT NULL)
  )`;
  const results = await executeAtomicBatch(db, [
    db.prepare(
      `UPDATE telegram_deliveries
          SET state = 'cancelled', done_at = ?, body = NULL, reason = 'freeze-claim-retracted'
        WHERE kind = 'freeze' AND state IN ('pending', 'retry')
          AND ${retractedJobPredicate.replaceAll("%JOB%", "telegram_deliveries.job_id")}`,
    ).bind(nowSec),
    db.prepare(
      `UPDATE telegram_jobs
          SET state = 'cancelled', completed_at = ?, error = 'freeze-claim-retracted'
        WHERE state IN ('planning', 'ready') AND state = 'planning' AND kind = 'freeze'
          AND ${retractedJobPredicate.replaceAll("%JOB%", "telegram_jobs.job_id")}`,
    ).bind(nowSec),
  ], { ...options, returnResults: true });
  return Number(results[0]?.meta?.changes ?? 0);
}

async function buildFreezeJobPage(
  ctx: TelegramJobPageContext<FreezeAlert>,
): Promise<{ deliveries: TelegramDeliveryInput[]; nextCursor: string | null }> {
  const event = ctx.payload;
  // Fan-out carries the dispatch start rounded down to the second.
  const softDeadlineAtMs = ctx.nowSec * 1000 + TELEGRAM_DISPATCH_SOFT_DEADLINE_MS;
  const options = telegramPlanningOptions(softDeadlineAtMs, ctx.signal);
  const rows = await runWithOverloadRetry(() => ctx.db.prepare(
    `SELECT s.chat_id, COALESCE(sub.alert_freeze, 0) AS direct_freeze
       FROM telegram_subscribers s
       LEFT JOIN telegram_subscriptions sub
         ON sub.chat_id = s.chat_id AND sub.stablecoin_id = ?
      WHERE s.chat_id > ?
        AND (s.global_alert_freeze = 1 OR sub.alert_freeze = 1)
        AND (s.alert_snooze_until_ts IS NULL OR s.alert_snooze_until_ts <= ?)
        AND (sub.alert_snooze_until_ts IS NULL OR sub.alert_snooze_until_ts <= ?)
        AND NOT (COALESCE(sub.alert_freeze, 0) = 0 AND COALESCE(sub.alert_freeze_override, 0) = 1)
      ORDER BY s.chat_id ASC
      LIMIT ?`,
  ).bind(event.stablecoinId, ctx.cursor ?? "", ctx.nowSec, ctx.nowSec, ctx.limit)
    .all<{ chat_id: string; direct_freeze: number }>(), 3, ctx.signal, options);
  const targets = rows.results ?? [];
  const alerts = { ...emptyAlerts(), freeze: [event] };
  const deliveries: TelegramDeliveryInput[] = [];
  for (const target of targets) {
    const directFollow = Number(target.direct_freeze) === 1;
    const html = formatConsolidatedMessage(alerts, {
      via: { presetIds: [], watchlist: directFollow, allStablecoins: !directFollow },
    });
    const privateChat = Number(target.chat_id) > 0;
    for (const [chunkIndex, chunk] of splitMessage(html).entries()) {
      const linkPreviewOptions = resolveAlertLinkPreviewOptions(alerts, chunkIndex) ?? undefined;
      deliveries.push({
        chatId: target.chat_id,
        seq: chunkIndex,
        body: chunk,
        replyMarkup: buildAlertReplyMarkup(alerts, chunkIndex, { privateChat }),
        ...(linkPreviewOptions ? { linkPreviewOptions } : {}),
        disableWebPagePreview: true,
        audience: "alert",
        coinIds: [event.stablecoinId],
        families: ["freeze"],
      });
    }
  }
  return {
    deliveries,
    nextCursor: targets.length < ctx.limit ? null : targets[targets.length - 1]!.chat_id,
  };
}

export const freezeJobHandler: TelegramJobKindHandler<FreezeAlert, "freeze"> = {
  kind: "freeze",
  buildPage: buildFreezeJobPage,
};
