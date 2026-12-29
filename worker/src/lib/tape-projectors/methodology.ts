/**
 * methodology.bumped:<domain> projectors.
 *
 * Source: the generated tape projection of the structured methodology histories.
 *
 * Pattern: first-observation plus in-place clock/payload reconciliation. Each
 * bounded changelog is driven through the static-catalog projector to insert
 * unseen entries, then reconciled against existing `tape_events` rows so
 * post-deploy `effectiveAt` re-dates update `ts` and `payload_json` without
 * replacing `event_id` permalinks or reviving suppressed rows.
 *
 * The event type slug is `methodology.bumped:<domain>` per the wire grammar
 * in §3.3 of the implementation plan; `<domain>` is a short lowercase tag.
 */
import {
  getMethodologyTapeDomains,
  type MethodologyDomain,
  type MethodologyTapeEntry,
} from "@shared/lib/methodology-versions/tape";
import { runWithOverloadRetry } from "../d1-overload-retry";
import { batchExecute } from "../db";
import {
  buildTapeEventId,
  severityForMethodologyBump,
  truncateSummary,
} from "../tape-event-helpers";
import type { TapeEventInsert } from "../tape-event-types";
import {
  projectStaticCatalogEntries,
  type ProjectorOptions,
  type ProjectorResult,
} from "./types";

interface ExistingMethodologyRow {
  event_id: string;
  source_row_id: string;
  ts: number;
  title: string;
  summary: string | null;
  severity: string;
  payload_effective_at: number | null;
  payload_date: string | null;
  payload_chars: number | null;
}

const METHODOLOGY_TRANSITION = "updated";

function hasValidEffectiveAt(entry: MethodologyTapeEntry): boolean {
  return Number.isSafeInteger(entry.effectiveAt) && entry.effectiveAt > 0;
}

function validChangelogEntries(spec: MethodologyDomain): MethodologyTapeEntry[] {
  const valid: MethodologyTapeEntry[] = [];
  for (const entry of spec.changelog) {
    if (!hasValidEffectiveAt(entry)) {
      console.warn(
        `[project-tape] Skipping methodology entry ${spec.domain} v${entry.version}: invalid effectiveAt (${String(entry.effectiveAt)})`,
      );
      continue;
    }
    valid.push(entry);
  }
  return valid;
}

function buildMethodologyEvent(
  spec: MethodologyDomain,
  entry: MethodologyTapeEntry,
): TapeEventInsert {
  const type = `methodology.bumped:${spec.domain}`;
  const tsMs = entry.effectiveAt * 1000;

  return {
    eventId: buildTapeEventId({
      tsMs,
      type,
      sourceTable: `methodology:${spec.domain}`,
      sourceRowId: entry.version,
      transition: METHODOLOGY_TRANSITION,
    }),
    type,
    severity: severityForMethodologyBump(entry.version),
    ts: tsMs,
    endsAt: null,
    coinId: null,
    issuerId: null,
    pegCurrency: null,
    chain: null,
    title: `${spec.label} v${entry.version}: ${entry.title}`,
    summary: truncateSummary(entry.summary),
    payload: {
      domain: spec.domain,
      version: entry.version,
      title: entry.title,
      date: entry.date,
      effectiveAt: entry.effectiveAt,
      impact: entry.impact,
    },
    sourceTable: `methodology:${spec.domain}`,
    sourceRowId: entry.version,
    transition: METHODOLOGY_TRANSITION,
    sourceUrl: spec.href,
    methodologyVersion: entry.version,
  };
}

export async function projectMethodologyBumps(
  db: D1Database,
  options?: ProjectorOptions,
): Promise<ProjectorResult> {
  let total = 0;
  const validByDomain: Array<{ spec: MethodologyDomain; entries: MethodologyTapeEntry[] }> = [];
  for (const spec of getMethodologyTapeDomains()) {
    const entries = validChangelogEntries(spec);
    if (entries.length === 0) continue;
    validByDomain.push({ spec, entries });
    const result = await projectStaticCatalogEntries(db, {
      entries,
      buildEvent: (entry) => buildMethodologyEvent(spec, entry),
    }, options);
    total += result.projected;
  }

  if (options?.dryRun !== true && validByDomain.length > 0) {
    const existingResults = await runWithOverloadRetry(
      () =>
        db.batch<ExistingMethodologyRow>(
          validByDomain.map(({ spec }) =>
            db.prepare(
              `SELECT event_id, source_row_id, ts, title, summary, severity,
                      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.effectiveAt') END AS payload_effective_at,
                      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.date') END AS payload_date,
                      length(payload_json) AS payload_chars
                 FROM tape_events INDEXED BY idx_tape_source_key
                WHERE source_table = ? AND transition = ? AND type = ?`,
            ).bind(`methodology:${spec.domain}`, METHODOLOGY_TRANSITION, `methodology.bumped:${spec.domain}`),
          ),
        ),
      3,
    );
    const updates: D1PreparedStatement[] = [];
    for (let index = 0; index < validByDomain.length; index += 1) {
      const { spec, entries } = validByDomain[index]!;
      const existingRows = existingResults[index]?.results ?? [];
      if (existingRows.length === 0) continue;
      const existingByVersion = new Map(existingRows.map((row) => [row.source_row_id, row]));
      for (const entry of entries) {
        const existing = existingByVersion.get(entry.version);
        if (!existing) continue;
        const event = buildMethodologyEvent(spec, entry);
        const expectedPayloadJson = JSON.stringify(event.payload);
        const expectedPayloadChars = Array.from(expectedPayloadJson).length;
        if (
          existing.ts !== event.ts ||
          existing.title !== event.title ||
          existing.summary !== event.summary ||
          existing.severity !== event.severity ||
          existing.payload_effective_at !== entry.effectiveAt ||
          existing.payload_date !== entry.date ||
          existing.payload_chars !== expectedPayloadChars
        ) {
          updates.push(
            db.prepare(
              `UPDATE tape_events SET ts = ?, title = ?, summary = ?, severity = ?, payload_json = ? WHERE event_id = ?`,
            ).bind(event.ts, event.title, event.summary, event.severity, expectedPayloadJson, existing.event_id),
          );
        }
      }
    }
    if (updates.length > 0) {
      await batchExecute(db, updates);
    }
  }

  return { projected: total, advanced: null };
}
