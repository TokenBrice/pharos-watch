import { executeAtomicBatch, runChunkedInFilter } from "../../lib/db";
import { buildUpsertPendingDepegStmt } from "../../lib/depeg-pending";
import { serializeDepegPriceCoverage } from "../../lib/depeg-helpers";
import type { DepegPersistenceCommand } from "./types";

function buildCloseProtectedDuplicateOpenRowsStmt(
  db: D1Database,
  command: Extract<DepegPersistenceCommand, { type: "close-event" }>,
): D1PreparedStatement {
  // Close any un-deletable DDR-referenced same-coin, same-direction duplicate open
  // rows alongside their keeper so retained canonical source rows never become zombies.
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
              peak_escalation_candidate_seen_at = NULL
        WHERE ended_at IS NULL
          AND id != ?
          AND stablecoin_id = (SELECT stablecoin_id FROM depeg_events WHERE id = ?)
          AND direction = (SELECT direction FROM depeg_events WHERE id = ?)
          AND started_at < ?
          AND (
            EXISTS (
              SELECT 1 FROM depeg_resolver_incidents
              WHERE first_event_id = depeg_events.id OR current_event_id = depeg_events.id
            )
            OR EXISTS (
              SELECT 1 FROM depeg_resolver_incident_event_links WHERE event_id = depeg_events.id
            )
          )`,
    )
    .bind(command.endedAt, command.id, command.id, command.id, command.endedAt);
}
function buildDepegPersistenceStatement(
  db: D1Database,
  command: Exclude<DepegPersistenceCommand, { type: "delete-event" }>,
): D1PreparedStatement {
  switch (command.type) {
    case "upsert-pending":
      return buildUpsertPendingDepegStmt(db, command.payload);
    case "close-event":
      return db
        .prepare("UPDATE depeg_events SET ended_at = ?, recovery_price = ?, close_reason = ?, recovery_peg_reference = ?, recovery_first_seen_at = NULL, recovery_last_seen_at = NULL, recovery_evidence_source = NULL, recovery_usd_first_seen_at = NULL, recovery_usd_observed_at = NULL, reference_hold_json = NULL, peak_escalation_candidate_at = NULL, peak_escalation_candidate_seen_at = NULL WHERE id = ?")
        .bind(command.endedAt, command.recoveryPrice, command.closeReason, command.recoveryPegReference ?? null, command.id);
    case "update-peak":
      return db
        .prepare(`UPDATE depeg_events SET peak_deviation_bps = ?, peak_price = ?, peak_peg_reference = ?, peak_quote_domain = ?, peer_basis_json = CASE WHEN ? IS NULL THEN peer_basis_json
          ELSE json_set(CASE WHEN (CASE WHEN json_valid(peer_basis_json) THEN json_type(peer_basis_json) END) = 'object' THEN peer_basis_json ELSE '{}' END, '$.peak', json(?)) END WHERE id = ?`)
        .bind(command.peakDeviationBps, command.peakPrice, command.peakPegReference ?? null, command.peakQuoteDomain ?? null,
          command.peakReceipt ?? null, command.peakReceipt ?? null, command.id);
    case "update-escalation":
      return db
        .prepare("UPDATE depeg_events SET peak_escalated_at = ?, peak_escalation_anchor_bps = ?, peak_escalation_candidate_at = ?, peak_escalation_candidate_seen_at = ? WHERE id = ? AND ended_at IS NULL")
        .bind(command.peakEscalatedAt, command.peakEscalationAnchorBps, command.peakEscalationCandidateAt, command.peakEscalationCandidateSeenAt, command.id);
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
    case "begin-recovery":
      return db
        .prepare("UPDATE depeg_events SET recovery_first_seen_at = ?, recovery_last_seen_at = ?, recovery_evidence_source = ?, recovery_usd_first_seen_at = ?, recovery_usd_observed_at = ? WHERE id = ?")
        .bind(command.firstSeenAt, command.lastSeenAt, command.source ?? null, command.usdObservedAt ?? null, command.usdObservedAt ?? null, command.id);
    case "continue-recovery":
      return db
        .prepare("UPDATE depeg_events SET recovery_last_seen_at = ?, recovery_usd_observed_at = ? WHERE id = ?")
        .bind(command.lastSeenAt, command.usdObservedAt ?? null, command.id);
    case "clear-recovery":
      return db
        .prepare("UPDATE depeg_events SET recovery_first_seen_at = NULL, recovery_last_seen_at = NULL, recovery_evidence_source = NULL, recovery_usd_first_seen_at = NULL, recovery_usd_observed_at = NULL WHERE id = ? AND (recovery_first_seen_at IS NOT NULL OR recovery_last_seen_at IS NOT NULL OR recovery_usd_observed_at IS NOT NULL OR recovery_usd_first_seen_at IS NOT NULL)")
        .bind(command.id);
  }
}

async function loadEventAssetIds(
  db: D1Database,
  commands: DepegPersistenceCommand[],
): Promise<Map<number, string>> {
  const eventIds = [...new Set(commands.flatMap((command) =>
    command.type === "upsert-pending" ? [] : [command.id]
  ))];
  const rows: Array<{ id: number; stablecoin_id: string }> = [];
  await runChunkedInFilter(
    eventIds,
    (placeholders) => `SELECT id, stablecoin_id FROM depeg_events WHERE id IN (${placeholders})`,
    async (sql, binds) => {
      const result = await db.prepare(sql).bind(...binds).all<{ id: number; stablecoin_id: string }>();
      rows.push(...(result.results ?? []));
    },
  );
  return new Map(rows.map((row) => [row.id, row.stablecoin_id]));
}

export async function persistDepegCommands(
  db: D1Database,
  commands: DepegPersistenceCommand[],
): Promise<number> {
  if (commands.length === 0) return 0;
  const eventAssetIds = await loadEventAssetIds(db, commands);
  const groups = new Map<string, { statements: D1PreparedStatement[]; duplicateIds: number[] }>();

  for (const command of commands) {
    const assetId = command.type === "upsert-pending"
      ? command.payload.stablecoinId
      : eventAssetIds.get(command.id) ?? `event:${command.id}`;
    const group = groups.get(assetId) ?? { statements: [], duplicateIds: [] };
    if (command.type === "delete-event") group.duplicateIds.push(command.id);
    else {
      group.statements.push(buildDepegPersistenceStatement(db, command));
      if (command.type === "close-event") {
        group.statements.push(buildCloseProtectedDuplicateOpenRowsStmt(db, command));
      }
    }
    groups.set(assetId, group);
  }

  for (const { statements, duplicateIds } of groups.values()) {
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
    await executeAtomicBatch(db, statements);
  }
  return commands.length;
}
