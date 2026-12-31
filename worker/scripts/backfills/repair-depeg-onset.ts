import { reviewedDepegDisputeSql } from "@shared/data/depegs/reviewed-depeg-disposition-sql";
import { getMethodologyVersionAt } from "@shared/lib/methodology-versions/windows.generated";
import { formatPrice } from "@shared/lib/format";
import { DEPEG_CLAIM_RETRACTED_REASON } from "@shared/types/tape-event-constants";
import { errorResponse, jsonResponse } from "../../src/lib/api-response";
import { REVIEWED_ONSET_REPAIR as R } from "../../src/lib/depeg-onset-override";
import {
  prepareRepairAuthorizationConsumption,
  repairAuthorizationIdentityBinds,
  repairAuthorizationIdSubquery,
  type DdrRepairOperation,
} from "../../src/lib/depeg-resolver-repair-store";
import { severityForDepegOpened } from "../../src/lib/tape-event-helpers";
import { PEAK_WORSENED_CACHE_KEY } from "../../src/lib/tape-projectors/depeg";

const JOB = "repair-depeg-onset";
/** `SNAPSHOT_KEYS.depeg`; operator scripts may not import cron modules, so the suite pins the match. */
const TELEGRAM_DEPEG_SNAPSHOT_KEY = "alert:depeg-snapshot";
const GRANT_TTL_SEC = 15 * 60;
const TIME_TRAVEL_BOOKMARK = /^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{32}$/;
const PEAK_BPS = Math.abs(R.peakBps);
const TAPE_ROWS = `source_table = 'depeg_events' AND suppressed_at IS NULL
  AND (source_row_id = '${R.eventId}' OR source_row_id GLOB '${R.eventId}:*')`;
const SEEN_PATH = `'$."${R.eventId}"'`;
const SNAPSHOT_EVENT_ID_PATH = `'$."${R.stablecoinId}".eventId'`;
const SNAPSHOT_PATH = `'$."${R.stablecoinId}".deviationBps'`;

/** Named so the preview can say which reviewed fact no longer holds. Every one must hold for a write. */
const PRECONDITIONS = {
  eventMatchesReview: `EXISTS (SELECT 1 FROM depeg_events WHERE id = ${R.eventId} AND stablecoin_id = '${R.stablecoinId}'
    AND symbol = '${R.symbol}' AND peg_type = 'peggedUSD' AND direction = '${R.direction}' AND source = 'live' AND ended_at IS NULL
    AND started_at = ${R.detectedStartedAt} AND start_price = ${R.detectedStartPrice} AND peg_reference = 1
    AND peak_deviation_bps BETWEEN ${R.peakBps} AND ${R.detectedPeakBps})`,
  eventNotDisputed: `EXISTS (SELECT 1 FROM depeg_events e WHERE e.id = ${R.eventId} AND NOT ${reviewedDepegDisputeSql("e")})`,
  // Either receipt would keep the old onset authoritative for scoring after the row moves.
  noCompetingOnsetReceipt: `EXISTS (SELECT 1 FROM depeg_events WHERE id = ${R.eventId} AND admitted_coverage_json IS NULL
    AND instr(COALESCE(peer_basis_json, ''), 'peer-relative') = 0)`,
  noOverlappingEvent: `NOT EXISTS (SELECT 1 FROM depeg_events WHERE stablecoin_id = '${R.stablecoinId}' AND id != ${R.eventId}
    AND COALESCE(ended_at, ${R.detectedStartedAt}) >= ${R.startedAt})`,
  incidentMatchesReview: `EXISTS (SELECT 1 FROM depeg_resolver_incidents WHERE incident_key = '${R.incidentKey}'
    AND stablecoin_id = '${R.stablecoinId}' AND incident_state = 'active' AND source_fingerprint = '${R.sourceFingerprint}'
    AND first_event_id = ${R.eventId} AND current_event_id = ${R.eventId}
    AND first_started_at = ${R.detectedStartedAt} AND current_started_at = ${R.detectedStartedAt})`,
  onlyLinkedEvent: `(SELECT group_concat(event_id) FROM depeg_resolver_incident_event_links
    WHERE incident_key = '${R.incidentKey}') = '${R.eventId}'`,
  forecastSealed: `EXISTS (SELECT 1 FROM depeg_resolver_public_predictions WHERE id = ${R.publicPredictionId}
    AND event_id = ${R.eventId} AND incident_key = '${R.incidentKey}' AND length(row_hash) = 64)`,
  forecastNotCorrected: `NOT EXISTS (SELECT 1 FROM depeg_resolver_prediction_errata WHERE public_prediction_id = ${R.publicPredictionId})`,
  noUnusedGrant: `NOT EXISTS (SELECT 1 FROM depeg_resolver_event_repair_authorizations a WHERE a.event_id = ${R.eventId}
    AND NOT EXISTS (SELECT 1 FROM depeg_resolver_event_repair_authorization_uses u WHERE u.authorization_id = a.id))`,
  openedTapePresent: `((SELECT COUNT(*) FROM tape_events WHERE ${TAPE_ROWS} AND transition = 'opened') = 1)`,
  peakWorsenedBaselineValid: `EXISTS (SELECT 1 FROM cache WHERE key = '${PEAK_WORSENED_CACHE_KEY}' AND json_valid(value)
    AND json_type(value, ${SEEN_PATH}) IN ('integer', 'real')
    AND CAST(json_extract(value, ${SEEN_PATH}) AS REAL) >= 0)`,
  telegramBaselineValid: `EXISTS (SELECT 1 FROM cache WHERE key = '${TELEGRAM_DEPEG_SNAPSHOT_KEY}' AND json_valid(value)
    AND json_extract(value, ${SNAPSHOT_EVENT_ID_PATH}) = ${R.eventId}
    AND json_type(value, ${SNAPSHOT_PATH}) IN ('integer', 'real')
    AND CAST(json_extract(value, ${SNAPSHOT_PATH}) AS REAL) >= 0)`,
} as const;

/** Mutated values only; the Time Travel bookmark covers the rest of the database. */
const PRE_IMAGE_SQL = `json_object(
  'event', (SELECT json_object('started_at', started_at, 'start_price', start_price, 'peak_deviation_bps', peak_deviation_bps,
      'peak_price', peak_price, 'peak_peg_reference', peak_peg_reference, 'peak_quote_domain', peak_quote_domain)
    FROM depeg_events WHERE id = ${R.eventId}),
  'incident', (SELECT json_object('current_started_at', current_started_at, 'updated_at', updated_at)
    FROM depeg_resolver_incidents WHERE incident_key = '${R.incidentKey}'),
  'forecastRowHash', (SELECT row_hash FROM depeg_resolver_public_predictions WHERE id = ${R.publicPredictionId}),
  'tape', (SELECT json_group_array(json_object('id', id, 'transition', transition, 'ts', ts, 'severity', severity, 'title', title,
      'summary', summary, 'payload_json', payload_json, 'methodology_version', methodology_version))
    FROM tape_events WHERE ${TAPE_ROWS}),
  'peakWorsenedSeen', (SELECT CASE WHEN json_valid(value) THEN json_extract(value, ${SEEN_PATH}) END
    FROM cache WHERE key = '${PEAK_WORSENED_CACHE_KEY}'),
  'telegramPeak', (SELECT CASE WHEN json_valid(value) THEN json_extract(value, ${SNAPSHOT_PATH}) END
    FROM cache WHERE key = '${TELEGRAM_DEPEG_SNAPSHOT_KEY}'))`;

const REPAIRED_SQL = `EXISTS (SELECT 1 FROM depeg_events e
    JOIN depeg_resolver_incidents i ON i.current_event_id = e.id AND i.incident_key = '${R.incidentKey}'
    JOIN depeg_resolver_public_predictions p ON p.id = ${R.publicPredictionId}
    JOIN depeg_resolver_prediction_errata er ON er.public_prediction_id = p.id
   WHERE e.id = ${R.eventId} AND e.ended_at IS NULL AND e.started_at = ${R.startedAt} AND i.current_started_at = e.started_at
     AND e.start_price = ${R.startPrice} AND e.peak_price = ${R.startPrice} AND e.peak_deviation_bps = ${R.peakBps}
     AND NOT ${reviewedDepegDisputeSql("e")}
     AND er.reason = 'event_identity_error' AND er.row_hash_before = p.row_hash)
  AND (SELECT COUNT(*) FROM depeg_resolver_prediction_errata WHERE public_prediction_id = ${R.publicPredictionId}) = 1
  AND (SELECT group_concat(operation) FROM (SELECT u.operation FROM depeg_resolver_event_repair_authorizations a
    JOIN depeg_resolver_event_repair_authorization_uses u ON u.authorization_id = a.id
    WHERE a.event_id = ${R.eventId} AND a.created_at = ? ORDER BY u.operation)) = 'identity_update,incident_current_update'
  AND (SELECT COUNT(*) FROM tape_events WHERE ${TAPE_ROWS} AND transition = 'opened'
    AND ts = ${R.startedAt * 1000} AND json_extract(payload_json, '$.startedAt') = ${R.startedAt}
    AND json_extract(payload_json, '$.absDeviationBps') = ${PEAK_BPS}
    AND json_extract(payload_json, '$.signedDeviationBps') = ${R.peakBps}) = 1
  AND (SELECT COUNT(*) FROM tape_events WHERE ${TAPE_ROWS} AND transition = 'updated') = 0
  AND EXISTS (SELECT 1 FROM cache WHERE key = '${PEAK_WORSENED_CACHE_KEY}' AND json_valid(value)
    AND json_type(value, ${SEEN_PATH}) IN ('integer', 'real')
    AND CAST(json_extract(value, ${SEEN_PATH}) AS REAL) >= ${PEAK_BPS})
  AND EXISTS (SELECT 1 FROM cache WHERE key = '${TELEGRAM_DEPEG_SNAPSHOT_KEY}' AND json_valid(value)
    AND json_extract(value, ${SNAPSHOT_EVENT_ID_PATH}) = ${R.eventId}
    AND json_type(value, ${SNAPSHOT_PATH}) IN ('integer', 'real')
    AND CAST(json_extract(value, ${SNAPSHOT_PATH}) AS REAL) >= ${PEAK_BPS})`;

function buildStatements(db: D1Database, input: { now: number; reviewedBy: string; bookmark: string }): D1PreparedStatement[] {
  const { now, reviewedBy, bookmark } = input;
  const expiresAt = now + GRANT_TTL_SEC;
  const note = `${R.decision} (#${R.issue}): the depeg began ${new Date(R.startedAt * 1000).toISOString()}, not when the detector first saw it`;
  // result has CHECK ('ok','error'), so a failed guard aborts the whole import.
  // SAFETY: condition and details are the static fragments above; caller values are bound.
  const guard = (phase: "before" | "after", condition: string, conditionBinds: unknown[], details: string) => db.prepare(`
    INSERT INTO admin_action_audit (created_at, actor, action, target, result, details_json, intent_key)
    VALUES (?, ?, '${JOB}', '${R.eventId}', CASE WHEN ${condition} THEN 'ok' ELSE 'guard_failed' END,
      json_object('decision', '${R.decision}', 'bookmark', ?, 'state', json(${details})), '${R.decision}:${R.eventId}:${phase}')`)
    .bind(now, reviewedBy, ...conditionBinds, bookmark);
  const grant = (operation: DdrRepairOperation, columns: string[]) => {
    const identity = { eventId: R.eventId, incidentKey: R.incidentKey, operation, createdAt: now, expiresAt, createdBy: reviewedBy };
    return {
      identity,
      statements: [
        db.prepare(`INSERT INTO depeg_resolver_event_repair_authorizations
          (event_id, incident_key, operation, columns_json, required_erratum_id, reason, created_at, expires_at, created_by)
          SELECT event_id, incident_key, ?, ?, id, ?, ?, ?, ? FROM depeg_resolver_prediction_errata WHERE public_prediction_id = ?`)
          .bind(operation, JSON.stringify(columns), note, now, expiresAt, reviewedBy, R.publicPredictionId),
        prepareRepairAuthorizationConsumption(db, identity, now, reviewedBy),
      ],
    };
  };
  const identityGrant = grant("identity_update", ["start_price", "started_at"]);
  const incidentGrant = grant("incident_current_update", ["current_started_at"]);
  return [
    guard("before", Object.values(PRECONDITIONS).join(" AND "), [], PRE_IMAGE_SQL),
    db.prepare(`INSERT INTO depeg_resolver_prediction_errata
      (public_prediction_id, incident_key, event_id, assessment_id, reason, operator_note, row_hash_before, created_at, created_by)
      SELECT id, incident_key, event_id, assessment_id, 'event_identity_error', ?, row_hash, ?, ?
        FROM depeg_resolver_public_predictions WHERE id = ?`).bind(note, now, reviewedBy, R.publicPredictionId),
    ...identityGrant.statements,
    // One UPDATE: the identity grant is single-use.
    db.prepare(`UPDATE depeg_events SET started_at = ?, start_price = ?, peak_deviation_bps = ?, peak_price = ?,
      peak_peg_reference = 1, peak_quote_domain = 'usd' WHERE id = ?`)
      .bind(R.startedAt, R.startPrice, R.peakBps, R.startPrice, R.eventId),
    ...incidentGrant.statements,
    db.prepare(`INSERT INTO depeg_resolver_incident_revisions
      (incident_key, previous_event_id, current_event_id, reason, repair_authorization_id, erratum_id, created_at, created_by)
      SELECT incident_key, event_id, event_id, ?, ${repairAuthorizationIdSubquery()}, id, ?, ?
        FROM depeg_resolver_prediction_errata WHERE public_prediction_id = ?`)
      .bind(note, ...repairAuthorizationIdentityBinds(incidentGrant.identity), now, reviewedBy, R.publicPredictionId),
    db.prepare("UPDATE depeg_resolver_incidents SET current_started_at = ?, updated_at = ? WHERE incident_key = ?")
      .bind(R.startedAt, now, R.incidentKey),
    // The opened claim is never re-projected, and earlier "peak worsened" claims sit below the reviewed peak.
    db.prepare(`UPDATE tape_events SET ts = ?, severity = ?, title = ?, summary = ?, methodology_version = ?,
      payload_json = json_set(payload_json, '$.startedAt', ?, '$.absDeviationBps', ?, '$.signedDeviationBps', ?)
      WHERE ${TAPE_ROWS} AND transition = 'opened'`)
      .bind(R.startedAt * 1000, severityForDepegOpened(PEAK_BPS), `${R.symbol} depeg opened (−${PEAK_BPS} bps)`,
        `Trading at ${formatPrice(R.startPrice)} (${R.direction} peg).`, getMethodologyVersionAt("depeg-dews", R.startedAt),
        R.startedAt, PEAK_BPS, R.peakBps),
    db.prepare(`UPDATE tape_events SET suppressed_at = ?, suppression_reason = ? WHERE ${TAPE_ROWS} AND transition = 'updated'`)
      .bind(now, DEPEG_CLAIM_RETRACTED_REASON),
    // Both baselines must already hold at least the historical peak without lowering any higher watermark,
    // or the next run announces it as new. updated_at stays: Telegram pairs the snapshot clock with pending-recovery.
    db.prepare(`UPDATE cache SET value = CASE WHEN CAST(json_extract(value, ${SEEN_PATH}) AS REAL) < ?
      THEN json_set(value, ${SEEN_PATH}, ?) ELSE value END
      WHERE key = ? AND json_valid(value) AND json_type(value, ${SEEN_PATH}) IN ('integer', 'real')`)
      .bind(PEAK_BPS, PEAK_BPS, PEAK_WORSENED_CACHE_KEY),
    db.prepare(`UPDATE cache SET value = CASE WHEN CAST(json_extract(value, ${SNAPSHOT_PATH}) AS REAL) < ?
      THEN json_set(value, ${SNAPSHOT_PATH}, ?) ELSE value END
      WHERE key = ? AND json_valid(value) AND json_extract(value, ${SNAPSHOT_EVENT_ID_PATH}) = ?
        AND json_type(value, ${SNAPSHOT_PATH}) IN ('integer', 'real')`)
      .bind(PEAK_BPS, PEAK_BPS, TELEGRAM_DEPEG_SNAPSHOT_KEY, R.eventId),
    guard("after", REPAIRED_SQL, [now], PRE_IMAGE_SQL),
  ];
}

/** Reviewed one-incident repair. See docs/runbooks/one-shot-backfills.md#repair-depeg-onset. */
export async function handleRepairDepegOnset({ db, url }: { db: D1Database; url: URL }): Promise<Response> {
  const dryRun = url.searchParams.get("dry-run") === "true";
  const bookmark = url.searchParams.get("bookmark") ?? "";
  const reviewedBy = url.searchParams.get("reviewed-by")?.trim() ?? "";
  if (!dryRun && (!TIME_TRAVEL_BOOKMARK.test(bookmark) || !reviewedBy)) {
    return errorResponse(400, "Live repair requires bookmark=<Time Travel bookmark> and reviewed-by=<operator>");
  }
  // SAFETY: names and conditions come from the static PRECONDITIONS record.
  const checks = await db.prepare(`SELECT ${Object.entries(PRECONDITIONS).map(([name, sql]) => `${sql} AS ${name}`).join(", ")},
    ${PRE_IMAGE_SQL} AS preImage`).first<Record<string, unknown>>();
  const failed = Object.keys(PRECONDITIONS).filter((name) => checks?.[name] !== 1);
  const preImage: unknown = typeof checks?.preImage === "string" ? JSON.parse(checks.preImage) : null;
  if (dryRun) return jsonResponse({ dryRun, ready: failed.length === 0, failed, preImage, repair: R });
  if (failed.length > 0) return jsonResponse({ error: "Reviewed preconditions no longer hold; nothing written", failed, preImage }, { status: 409 });

  const now = Math.floor(Date.now() / 1000);
  await db.batch(buildStatements(db, { now, reviewedBy, bookmark }));
  const readback = await db.prepare(`SELECT ${REPAIRED_SQL} AS repaired, ${PRE_IMAGE_SQL} AS state`).bind(now)
    .first<{ repaired: number; state: string }>();
  if (readback?.repaired !== 1) throw new Error("Repair readback failed; reconcile the ledgers before any retry");
  return jsonResponse({ applied: true, bookmark, preImage, state: JSON.parse(readback.state) });
}
