/**
 * Static connection budget for the ADR-26 heavy Safety Score V9 Queue
 * continuation surface (`pharos-v9-continuation`). Stored separately from
 * `shared/lib/cron-jobs.ts` so the V9 evaluation-build manifest closure stays
 * unchanged while `check-cron-connection-budget.ts` accounts for both the
 * `:22`/`:52` post-lease Queue send and the heavy `queue()` consumer.
 *
 * Commit archives the accepted capture to R2. When that `put()` outlives its
 * local wait, it is handed to `ctx.waitUntil()` still awaiting headers, and the
 * post-settlement Queue `send()` can then open beside it. Both the `queue()`
 * consumer (`maxConnections`) and the `:52` producer, whose resume can run an
 * inline Commit before sending, reserve the handed-off put plus the send.
 */
const ARCHIVE_HANDOFF_CONNECTIONS = 1;
const POST_SETTLEMENT_SEND_CONNECTIONS = 1;

export const V9_CONTINUATION_CONNECTION_BUDGET = {
  surface: "v9-continuation" as const,
  worker: "heavy" as const,
  archiveHandoffConnections: ARCHIVE_HANDOFF_CONNECTIONS,
  maxConnections: ARCHIVE_HANDOFF_CONNECTIONS + POST_SETTLEMENT_SEND_CONNECTIONS,
  postSettlementSendConnections: POST_SETTLEMENT_SEND_CONNECTIONS,
  producerScheduleKeys: ["v9PublicationOffset"] as const,
} as const;
