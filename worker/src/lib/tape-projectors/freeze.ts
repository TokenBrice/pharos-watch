/**
 * freeze.* projectors. Source: `blacklist_events` (explicit transition table).
 *
 *   - freeze.blocked    : event_type = 'blacklist'
 *   - freeze.unblocked  : event_type = 'unblacklist'
 *   - freeze.destroyed  : event_type = 'destroy'
 */
import { formatCompactUsdShortLowerK } from "@shared/lib/format";
import { FREEZE_CLAIM_RETRACTED_REASON } from "@shared/types/tape-event-constants";
import { resolveChainId } from "@shared/types/chain-identity";
import {
  severityForFreezeBlocked,
  severityForFreezeDestroyed,
} from "../tape-event-helpers";
import { getBlacklistConfigByKey } from "../blacklist-contracts";
import {
  makeTapeEvent,
  retractSuppressedClaims,
  tapeEventInsertBindings,
} from "../tape-event-store";
import type { BlacklistPersistedRow } from "../blacklist/shared";
import type { TapeEventInsert } from "../tape-event-types";
import {
  finalizeProjectorBatch,
  fetchRowsWithTieExpansion,
  resolveProjectorOptions,
  sourceReconciliationSince,
  type ProjectorOptions,
  type ProjectorResult,
} from "./types";

type BlacklistSourceRow = Pick<BlacklistPersistedRow,
  | "id"
  | "stablecoin"
  | "chain_id"
  | "chain_name"
  | "event_type"
  | "amount_usd_at_event"
  | "timestamp"
  | "config_key"
  | "suppression_reason"
> & {
  methodology_version: string | null;
  rowid: number;
};

const BLACKLIST_VARIANTS = [
  { variant: "blocked",     eventType: "blacklist",   slug: "freeze.blocked",     transition: "opened"    },
  { variant: "unblocked",   eventType: "unblacklist", slug: "freeze.unblocked",   transition: "resolved"  },
  { variant: "destroyed",   eventType: "destroy",     slug: "freeze.destroyed",   transition: "opened"    },
] as const;

type BlacklistVariant = (typeof BLACKLIST_VARIANTS)[number];

export function prepareFreezeInsert(
  db: D1Database,
  event: TapeEventInsert,
  nowSec: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR REPLACE INTO tape_events
         (event_id, type, severity, ts, ends_at, coin_id, issuer_id, peg_currency,
          chain, title, summary, payload_json, source_table, source_row_id,
          transition, source_url, methodology_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_table, source_row_id, transition) DO UPDATE SET
         severity = excluded.severity, title = excluded.title,
         summary = excluded.summary, payload_json = excluded.payload_json
       WHERE tape_events.suppressed_at IS NULL
         AND EXISTS (
           SELECT 1 FROM blacklist_events AS source
            WHERE source.id = excluded.source_row_id
              AND source.suppression_reason IS NULL
              AND source.amount_usd_at_event IS json_extract(excluded.payload_json, '$.amountUsdAtEvent')
         )
         AND (tape_events.severity IS NOT excluded.severity
           OR tape_events.title IS NOT excluded.title
           OR tape_events.summary IS NOT excluded.summary
           OR tape_events.payload_json IS NOT excluded.payload_json)`,
    )
    .bind(...tapeEventInsertBindings(event, nowSec));
}

async function projectFreezeVariant(
  db: D1Database,
  spec: BlacklistVariant,
  options: ProjectorOptions | undefined,
): Promise<ProjectorResult> {
  const cursorKey = spec.slug;
  const reconcileSince = sourceReconciliationSince(options);
  const { since, until, limit } = await resolveProjectorOptions(db, cursorKey, options);
  // Revisit only changed, already-projected identities in the bounded source
  // or recovery-attempt window. Old source timestamps alone never replay history.
  const changedRows = (await db.prepare(
    `WITH changed AS MATERIALIZED (
       SELECT rowid FROM blacklist_events
        WHERE timestamp > ? AND event_type = ?
       UNION
       SELECT rowid FROM blacklist_events INDEXED BY idx_blacklist_events_attempted_type
        WHERE event_type = ? AND amount_last_attempted_at > ?
     )
     SELECT b.id, b.stablecoin, b.chain_id, b.chain_name, b.event_type,
            b.amount_usd_at_event, b.timestamp, b.methodology_version, b.config_key,
            b.suppression_reason, b.rowid AS rowid
       FROM changed
       CROSS JOIN blacklist_events AS b ON b.rowid = changed.rowid
       JOIN tape_events AS t INDEXED BY idx_tape_source_key
         ON t.source_table = 'blacklist_events' AND t.source_row_id = b.id AND t.transition = ?
      WHERE t.suppressed_at IS NULL
        ${until == null ? "" : "AND b.timestamp <= ?"}
        AND (b.suppression_reason IS NOT NULL OR
          CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.amountUsdAtEvent') END
            IS NOT b.amount_usd_at_event)
      ORDER BY b.timestamp ASC, b.rowid ASC LIMIT ?`,
  ).bind(reconcileSince, spec.eventType, spec.eventType, reconcileSince, spec.transition,
    ...(until == null ? [] : [until]), limit).all<BlacklistSourceRow>()).results ?? [];
  const retracted = changedRows.filter((row) => row.suppression_reason != null);
  await retractSuppressedClaims(db, {
    rows: retracted,
    dryRun: options?.dryRun,
    prepareStatement: (targetDb, row, nowSec) =>
      targetDb.prepare(
        `UPDATE tape_events SET suppressed_at = ?, suppression_reason = ?
          WHERE source_table = 'blacklist_events' AND source_row_id = ? AND transition = ?
            AND suppressed_at IS NULL
            AND EXISTS (SELECT 1 FROM blacklist_events WHERE id = ? AND suppression_reason IS NOT NULL)`,
      ).bind(nowSec, FREEZE_CLAIM_RETRACTED_REASON, row.id, spec.transition, row.id),
  });

  const freshRows = await fetchRowsWithTieExpansion<BlacklistSourceRow>(db, {
    selectSql: `SELECT id, stablecoin, chain_id, chain_name, event_type, amount_usd_at_event,
                      timestamp, methodology_version, config_key, rowid as rowid`,
    fromSql: "blacklist_events INDEXED BY idx_blacklist_events_public_event_page",
    timeColumn: "timestamp",
    // Reconcile delayed identities in a bounded event-time window; explicit
    // admin bounds can recover historical rows outside the scheduled window.
    trailingWhereSql: ` AND event_type = ? AND suppression_reason IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM tape_events INDEXED BY idx_tape_source_key
        WHERE source_table = 'blacklist_events'
          AND source_row_id = blacklist_events.id AND transition = ?
      )`,
    trailingBinds: [spec.eventType, spec.transition],
    orderBySql: "timestamp ASC, rowid ASC",
    since: reconcileSince,
    until,
    limit,
    getTime: (row) => row.timestamp,
  });
  const rows = [...freshRows, ...changedRows.filter((row) => row.suppression_reason == null)];
  if (rows.length === 0) return { projected: 0, advanced: null };

  const events: TapeEventInsert[] = [];
  let maxCursor = since;
  for (const row of rows) {
    const tsMs = row.timestamp * 1000;
    let severity: TapeEventInsert["severity"];
    if (spec.variant === "blocked") severity = severityForFreezeBlocked(row.amount_usd_at_event);
    else if (spec.variant === "destroyed") severity = severityForFreezeDestroyed(row.amount_usd_at_event);
    else severity = "info";

    const amountStr = row.amount_usd_at_event != null && row.amount_usd_at_event > 0
      ? formatCompactUsdShortLowerK(row.amount_usd_at_event)
      : null;
    let title: string;
    let summary: string;
    if (spec.variant === "destroyed") {
      title = amountStr
        ? `${row.stablecoin} ${amountStr} destroyed · ${row.chain_name}`
        : `${row.stablecoin} funds destroyed · ${row.chain_name}`;
      summary = amountStr
        ? `Issuer destroyed ${amountStr} of ${row.stablecoin} on ${row.chain_name}.`
        : `Issuer destroyed ${row.stablecoin} balance on ${row.chain_name}.`;
    } else if (spec.variant === "unblocked") {
      title = `${row.stablecoin} address unfrozen · ${row.chain_name}`;
      summary = `Issuer removed a ${row.stablecoin} address from the blacklist on ${row.chain_name}.`;
    } else {
      title = amountStr
        ? `${row.stablecoin} freeze ${amountStr} · ${row.chain_name}`
        : `${row.stablecoin} address frozen · ${row.chain_name}`;
      summary = amountStr
        ? `Issuer froze ${amountStr} of ${row.stablecoin} on ${row.chain_name}.`
        : `Issuer froze a ${row.stablecoin} address on ${row.chain_name}.`;
    }

    const resolvedStablecoinId = row.config_key
      ? getBlacklistConfigByKey(row.config_key)?.stablecoinId ?? null
      : null;
    events.push(makeTapeEvent({
      type: spec.slug,
      severity,
      ts: tsMs,
      // New projections carry the canonical registry id from the verified
      // contract config. Historical rows lacking config_key retain their
      // original symbol-only projection and are intentionally not guessed.
      coinId: resolvedStablecoinId,
      issuerId: null,
      chain: resolveChainId(row.chain_id) ?? resolveChainId(row.chain_name),
      title,
      summary,
      payload: {
        stablecoin: row.stablecoin,
        chainId: row.chain_id,
        chainName: row.chain_name,
        amountUsdAtEvent: row.amount_usd_at_event,
        ...(row.amount_usd_at_event == null && spec.variant === "blocked" ? { amountUnknown: true } : {}),
        sourceEventId: row.id,
        stablecoinId: resolvedStablecoinId,
      },
      sourceTable: "blacklist_events",
      sourceRowId: row.id,
      transition: spec.transition,
      sourceUrl: "/freezewatch/",
      methodologyVersion: row.methodology_version ?? null,
    }));
    if (row.timestamp > maxCursor) maxCursor = row.timestamp;
  }

  return finalizeProjectorBatch(db, {
    events,
    maxCursor,
    cursorKey,
    options,
    prepareStatement: prepareFreezeInsert,
  });
}

export function projectFreezeBlocked(db: D1Database, options?: ProjectorOptions): Promise<ProjectorResult> {
  return projectFreezeVariant(db, BLACKLIST_VARIANTS[0], options);
}

export function projectFreezeUnblocked(db: D1Database, options?: ProjectorOptions): Promise<ProjectorResult> {
  return projectFreezeVariant(db, BLACKLIST_VARIANTS[1], options);
}

export function projectFreezeDestroyed(db: D1Database, options?: ProjectorOptions): Promise<ProjectorResult> {
  return projectFreezeVariant(db, BLACKLIST_VARIANTS[2], options);
}
