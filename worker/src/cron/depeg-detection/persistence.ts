import { toErrorMessage } from "@shared/lib/error-utils";
import { rethrowIfAborted, throwIfAborted } from "../../lib/abort";
import { executeAtomicBatch, runChunkedInFilter } from "../../lib/db";
import { buildUpsertPendingDepegStmt } from "../../lib/depeg-pending";
import { readDepegCoverageLedger, serializeDepegPriceCoverage } from "../../lib/depeg-helpers";
import { clipAdmittedCoverageToInterval } from "./repair";
import type { DepegPersistenceCommand } from "./types";

interface ProtectedDuplicateOpenRow {
  id: number;
  stablecoin_id: string;
  direction: string;
  started_at: number;
  admitted_coverage_json: string | null;
  disposition: string | null;
}

interface EventCloseMeta {
  id: number;
  stablecoin_id: string;
  direction: string;
}

function buildCloseProtectedDuplicateRowStmt(
  db: D1Database,
  row: ProtectedDuplicateOpenRow,
  endedAt: number,
): D1PreparedStatement {
  // Close verified un-deletable DDR-referenced same-coin, same-direction duplicate open
  // rows alongside their keeper while clipping any readable admitted coverage ledger
  // to [started_at, endedAt] so readDepegCoverageLedger stays valid.
  const ledger = row.admitted_coverage_json != null ? readDepegCoverageLedger(row) : undefined;
  const nextAdmittedJson = ledger != null
    ? JSON.stringify(clipAdmittedCoverageToInterval(ledger, row.started_at, endedAt))
    : row.admitted_coverage_json;
  return db
    .prepare(
      `UPDATE depeg_events SET ended_at = ?, recovery_price = NULL, close_reason = 'superseded-direction',
              recovery_peg_reference = NULL,
              recovery_first_seen_at = NULL,
              recovery_last_seen_at = NULL,
              recovery_evidence_source = NULL,
              recovery_usd_first_seen_at = NULL,
              recovery_usd_observed_at = NULL,
              reference_hold_json = NULL,
              peak_escalation_candidate_at = NULL,
              peak_escalation_candidate_seen_at = NULL,
              admitted_coverage_json = ?
        WHERE id = ?
          AND ended_at IS NULL
          AND started_at < ?
          AND admitted_coverage_json IS ?`,
    )
    .bind(endedAt, nextAdmittedJson, row.id, endedAt, row.admitted_coverage_json);
}

async function loadProtectedDuplicateOpenRows(
  db: D1Database,
  stablecoinIds: readonly string[],
): Promise<Map<string, ProtectedDuplicateOpenRow[]>> {
  const byKey = new Map<string, ProtectedDuplicateOpenRow[]>();
  if (stablecoinIds.length === 0) return byKey;
  await runChunkedInFilter(
    stablecoinIds,
    (placeholders) =>
      `SELECT id, stablecoin_id, direction, started_at, admitted_coverage_json, disposition
       FROM depeg_events
       WHERE ended_at IS NULL
         AND stablecoin_id IN (${placeholders})
         AND (
           EXISTS (
             SELECT 1 FROM depeg_resolver_incidents
             WHERE first_event_id = depeg_events.id OR current_event_id = depeg_events.id
           )
           OR EXISTS (
             SELECT 1 FROM depeg_resolver_incident_event_links WHERE event_id = depeg_events.id
           )
         )`,
    async (sql, binds) => {
      const result = await db.prepare(sql).bind(...binds).all<ProtectedDuplicateOpenRow>();
      for (const row of result.results ?? []) {
        const key = `${row.stablecoin_id}:${row.direction}`;
        const list = byKey.get(key) ?? [];
        list.push(row);
        byKey.set(key, list);
      }
    },
  );
  return byKey;
}

function buildDepegPersistenceStatement(
  db: D1Database,
  command: Exclude<DepegPersistenceCommand, { type: "delete-event" }>,
  seenAt?: number,
): D1PreparedStatement {
  switch (command.type) {
    case "upsert-pending":
      return buildUpsertPendingDepegStmt(db, command.payload);
    case "close-event": {
      const first = command.recoveryFirstSeenAt ?? null;
      const tier = command.recoveryTier ?? null;
      return db.prepare(`UPDATE depeg_events SET ended_at = ?, recovery_price = ?, close_reason = ?, recovery_peg_reference = ?,
        recovery_first_seen_at = ?, recovery_confirmed_first_in_band_at = ?, recovery_evidence_source = ?, recovery_evidence_tier = ?,
        recovery_last_seen_at = NULL, recovery_primary_first_seen_at = NULL, recovery_primary_last_seen_at = NULL,
        recovery_primary_observed_at = NULL, recovery_secondary_observed_at = NULL,
        recovery_usd_first_seen_at = NULL, recovery_usd_observed_at = NULL, reference_hold_json = NULL,
        peak_escalation_candidate_at = NULL, peak_escalation_candidate_seen_at = NULL WHERE id = ? AND ended_at IS NULL`)
        .bind(command.endedAt, command.recoveryPrice, command.closeReason, command.recoveryPegReference ?? null,
          first, first, tier === "sustained-primary" ? "primary" : tier, tier, command.id);
    }
    case "update-peak":
      return db
        .prepare(`UPDATE depeg_events SET peak_deviation_bps = ?, peak_price = ?, peak_peg_reference = ?, peak_quote_domain = ?, peer_basis_json = CASE WHEN ? IS NULL THEN peer_basis_json
          ELSE json_set(CASE WHEN (CASE WHEN json_valid(peer_basis_json) THEN json_type(peer_basis_json) END) = 'object' THEN peer_basis_json ELSE '{}' END, '$.peak', json(?)) END WHERE id = ?`)
        .bind(command.peakDeviationBps, command.peakPrice, command.peakPegReference ?? null, command.peakQuoteDomain ?? null,
          command.peakReceipt ?? null, command.peakReceipt ?? null, command.id);
    case "update-escalation":
      return db
        .prepare("UPDATE depeg_events SET peak_escalated_at = ?, peak_escalation_anchor_bps = ?, peak_escalation_candidate_at = ?, peak_escalation_candidate_seen_at = ?, peer_basis_json = CASE WHEN ? IS NULL THEN peer_basis_json ELSE json_set(CASE WHEN json_valid(peer_basis_json) THEN peer_basis_json ELSE '{}' END, '$.peakRun', json_array(?, ?)) END WHERE id = ? AND ended_at IS NULL")
        .bind(command.peakEscalatedAt, command.peakEscalationAnchorBps, command.peakEscalationCandidateAt, command.peakEscalationCandidateSeenAt,
          command.peakEscalationCandidateSeenAt, command.peakEscalationCandidateSeenAt, seenAt ?? command.peakEscalationCandidateSeenAt, command.id);
    case "record-price-coverage":
      return db.prepare(
        "UPDATE depeg_events SET price_coverage_json = ?, last_trusted_price_at = ?, price_coverage_gap_started_at = ?, reference_hold_json = ?, admitted_coverage_json = COALESCE(?, admitted_coverage_json) WHERE id = ?",
      ).bind(serializeDepegPriceCoverage(command.coverage), command.coverage.lastTrustedObservationAt, command.coverage.gapStartedAt,
        command.referenceHold ? JSON.stringify(command.referenceHold) : null,
        command.admittedCoverage ? JSON.stringify(command.admittedCoverage) : null, command.id);
    case "repair-coverage":
      if (command.coverage === undefined) {
        return db.prepare("UPDATE depeg_events SET admitted_coverage_json = ? WHERE id = ?")
          .bind(JSON.stringify(command.admittedCoverage), command.id);
      }
      return db.prepare(
        "UPDATE depeg_events SET price_coverage_json = ?, last_trusted_price_at = ?, price_coverage_gap_started_at = ?, admitted_coverage_json = COALESCE(?, admitted_coverage_json) WHERE id = ?",
      ).bind(serializeDepegPriceCoverage(command.coverage), command.coverage.lastTrustedObservationAt, command.coverage.gapStartedAt,
        command.admittedCoverage ? JSON.stringify(command.admittedCoverage) : null, command.id);
    case "touch-recovery":
      return db.prepare(command.secondary
        ? "UPDATE depeg_events SET recovery_last_seen_at = ? WHERE id = ? AND ended_at IS NULL"
        : "UPDATE depeg_events SET recovery_primary_last_seen_at = ? WHERE id = ? AND ended_at IS NULL")
        .bind(command.runAt, command.id);
    case "begin-recovery":
    case "continue-recovery": {
      const first = command.type === "begin-recovery" ? command.firstSeenAt : null;
      const observedAt = command.lastSeenAt;
      if (!command.source && command.usdObservedAt == null) {
        // An older Worker used the secondary columns with a null source for primary.
        return db.prepare(`UPDATE depeg_events SET
          recovery_primary_first_seen_at = COALESCE(?, recovery_primary_first_seen_at,
            CASE WHEN recovery_evidence_source IS NULL THEN recovery_first_seen_at END),
          recovery_primary_last_seen_at = ?, recovery_primary_observed_at = ?
          WHERE id = ? AND ended_at IS NULL`).bind(first, seenAt ?? observedAt, observedAt, command.id);
      }
      const usdAt = command.usdObservedAt ?? null;
      return db.prepare(`UPDATE depeg_events SET recovery_first_seen_at = COALESCE(?, recovery_first_seen_at),
        recovery_last_seen_at = ?, recovery_secondary_observed_at = ?, recovery_evidence_source = ?,
        recovery_usd_first_seen_at = CASE WHEN ? IS NULL THEN recovery_usd_first_seen_at ELSE ? END,
        recovery_usd_observed_at = ? WHERE id = ? AND ended_at IS NULL`)
        .bind(first, seenAt ?? observedAt, observedAt, command.source ?? "native", first, usdAt, usdAt, command.id);
    }
    case "clear-recovery":
      return db.prepare(`UPDATE depeg_events SET recovery_first_seen_at = NULL, recovery_last_seen_at = NULL,
        recovery_primary_first_seen_at = NULL, recovery_primary_last_seen_at = NULL, recovery_primary_observed_at = NULL,
        recovery_secondary_observed_at = NULL, recovery_evidence_source = NULL, recovery_usd_first_seen_at = NULL,
        recovery_usd_observed_at = NULL WHERE id = ? AND ended_at IS NULL`).bind(command.id);
  }
}

async function loadEventMeta(
  db: D1Database,
  commands: DepegPersistenceCommand[],
): Promise<Map<number, EventCloseMeta>> {
  const hasLiveCloseOrDelete = commands.some((command) =>
    command.type === "delete-event"
    || (command.type === "close-event" && command.closeReason !== "orphan-tracking-removed"),
  );
  if (!hasLiveCloseOrDelete) return new Map();
  const eventIds = [...new Set(commands.flatMap((command) =>
    command.type === "upsert-pending" ? [] : [command.id]
  ))];
  const rows: EventCloseMeta[] = [];
  await runChunkedInFilter(
    eventIds,
    (placeholders) => `SELECT id, stablecoin_id, direction FROM depeg_events WHERE id IN (${placeholders})`,
    async (sql, binds) => {
      const result = await db.prepare(sql).bind(...binds).all<EventCloseMeta>();
      rows.push(...(result.results ?? []));
    },
  );
  return new Map(rows.map((row) => [row.id, row]));
}

export class DepegPersistenceError extends AggregateError {
  constructor(readonly failures: ReadonlyMap<string, Error>) {
    super(failures.values(), `depeg-persistence-failed (${failures.size}): ${failures.values().next().value?.message}`);
  }
}

export async function persistDepegCommands(
  db: D1Database,
  commands: DepegPersistenceCommand[],
  seenAt?: number,
  signal?: AbortSignal,
): Promise<number> {
  throwIfAborted(signal);
  if (commands.length === 0) return 0;
  const eventMeta = await loadEventMeta(db, commands);
  const explicitCloseIds = new Set(
    commands.flatMap((command) => (command.type === "close-event" ? [command.id] : [])),
  );
  const closeStablecoinIds = [...new Set(
    commands.flatMap((command) => {
      if (command.type !== "close-event") return [];
      const meta = eventMeta.get(command.id);
      return meta ? [meta.stablecoin_id] : [];
    }),
  )];
  throwIfAborted(signal);
  const protectedByKey = await loadProtectedDuplicateOpenRows(db, closeStablecoinIds);
  const closedProtectedIds = new Set<number>();
  const groups = new Map<string, { statements: D1PreparedStatement[]; duplicateIds: number[] }>();

  for (const command of commands) {
    const meta = command.type === "upsert-pending" ? undefined : eventMeta.get(command.id);
    const assetId = command.type === "upsert-pending"
      ? command.payload.stablecoinId
      : meta?.stablecoin_id ?? `event:${command.id}`;
    const group = groups.get(assetId) ?? { statements: [], duplicateIds: [] };
    if (command.type === "delete-event") group.duplicateIds.push(command.id);
    else {
      group.statements.push(buildDepegPersistenceStatement(db, command, seenAt));
      if (command.type === "close-event" && meta) {
        for (const sibling of protectedByKey.get(`${meta.stablecoin_id}:${meta.direction}`) ?? []) {
          if (
            sibling.id === command.id
            || explicitCloseIds.has(sibling.id)
            || closedProtectedIds.has(sibling.id)
            || sibling.started_at >= command.endedAt
          ) continue;
          closedProtectedIds.add(sibling.id);
          group.statements.push(buildCloseProtectedDuplicateRowStmt(db, sibling, command.endedAt));
        }
      }
    }
    groups.set(assetId, group);
  }

  const failures = new Map<string, Error>();
  // Settle serially to keep the D1 pressure bounded across the asset roster.
  for (const [assetId, { statements, duplicateIds }] of groups) {
    throwIfAborted(signal);
    try {
      // Keep a large duplicate repair inside the same atomic batch as its keeper.
      if (duplicateIds.length > 0) {
        // Retain canonical source rows, including unsealed incidents. Evaluate
        // references in the delete itself so a concurrent link cannot be missed.
        statements.push(db.prepare(`DELETE FROM depeg_events WHERE id IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (
            SELECT 1 FROM depeg_resolver_incidents
            WHERE first_event_id = depeg_events.id OR current_event_id = depeg_events.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM depeg_resolver_incident_event_links WHERE event_id = depeg_events.id
          )`).bind(JSON.stringify(duplicateIds)));
      }
      await executeAtomicBatch(db, statements, { signal });
    } catch (error) {
      rethrowIfAborted(error, signal);
      failures.set(assetId, new Error(`${assetId}: ${toErrorMessage(error)}`, { cause: error }));
    }
  }
  if (failures.size) throw new DepegPersistenceError(failures);
  return commands.length;
}
