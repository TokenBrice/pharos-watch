import { logWorkerEventArgs } from "../structured-log";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { formatUtcDateOnly } from "@shared/lib/format";
import { WORKER_FROZEN_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { throwIfAborted } from "../abort";
import {
  batchExecute,
  buildInClause,
  D1_MAX_BOUND_PARAMETERS,
  executeAtomicBatch,
  deleteScopedRows,
  prepareMultiRowInsertStatements,
} from "../db";
import { chunkArray } from "../collections";
import { writeFreshnessSentinel } from "../db-cache";
import { sha256Hex } from "../hash";
import { runWithOverloadRetry } from "../d1-overload-retry";
import { writeDewsPublishedGeneration } from "../dews-publication-pointer";
import type { DewsComputedRow } from "./contracts";
import { startOfUtcDaySec } from "@shared/lib/time-buckets";
import { isDewsAlertBand } from "@shared/lib/classification";

/** Normal expiry is one day of rows; a backlog drains over later runs. */
const STRESS_HISTORY_PRUNE_RUN_ROWS = 5_000;

const DEWS_TABLES = new Set([
  "stress_signals",
  "stress_signal_history",
  "stress_signals_latest",
]);

/** Daily history and the ledger of the generations folded into it age out together. */
const DAILY_HISTORY_RETENTION_SEC = 365 * DAY_SECONDS;
const MAX_DAILY_CLAIM_ATTEMPTS = 3;

const DEWS_GENERATION_ROW_TARGETS = {
  latest: { sql: `/* pharos:dews:stress-latest-upsert */
         INSERT INTO stress_signals_latest
           (stablecoin_id, computed_at, score, band, signals_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(stablecoin_id) DO UPDATE SET
           computed_at = excluded.computed_at, score = excluded.score, band = excluded.band,
           signals_json = excluded.signals_json, updated_at = excluded.updated_at`, includeUpdatedAt: true },
  publication: { sql: "/* pharos:dews:publication-row-insert */\n         INSERT OR REPLACE INTO stress_signal_publication_rows\n           (stablecoin_id, computed_at, score, band, signals_json)\n         VALUES (?, ?, ?, ?, ?)", includeUpdatedAt: false },
} as const;

/**
 * Compute the set of stablecoin ids whose stress-signal rows should be
 * deleted. Preserves rows for any currently eligible coin AND any frozen
 * coin (which are excluded from PSI eligibility but whose history we
 * keep).
 */
export function computeStressSignalPruneIds(
  allDbIds: Set<string>,
  eligibleIds: Set<string>,
  frozenIds: ReadonlySet<string> = WORKER_FROZEN_IDS,
): Set<string> {
  const prune = new Set<string>();
  for (const id of allDbIds) {
    if (eligibleIds.has(id)) continue;
    if (frozenIds.has(id)) continue;
    prune.add(id);
  }
  return prune;
}

async function deleteOrphansForTable(
  db: D1Database,
  table: string,
  eligibleIds: Set<string>,
  options: { signal?: AbortSignal } = {},
): Promise<number> {
  if (!DEWS_TABLES.has(table)) throw new Error(`Invalid DEWS table: ${table}`);
  throwIfAborted(options.signal);

  const existingIds = await runWithOverloadRetry(() =>
    db
      // SAFETY: validated against DEWS_TABLES allowlist above.
      .prepare(
        // Recursive skip-scan instead of `SELECT DISTINCT`, which walked every
        // index entry (~53k/run, ~15.5M/day for stress_signal_history). Every
        // DEWS table leads an index with stablecoin_id (idx_stress_coin_date, and
        // the stress_signal_history / stress_signals_latest primary keys), so
        // this costs one index seek per distinct id.
        `/* pharos:dews:orphan-ids:${table} */
         WITH RECURSIVE ids(stablecoin_id) AS (
           SELECT MIN(stablecoin_id) FROM ${table}
           UNION ALL
           SELECT (SELECT MIN(stablecoin_id) FROM ${table} WHERE stablecoin_id > ids.stablecoin_id)
             FROM ids
            WHERE ids.stablecoin_id IS NOT NULL
         )
         SELECT stablecoin_id FROM ids WHERE stablecoin_id IS NOT NULL`,
      )
      .all<{ stablecoin_id: string }>(),
    3,
    options.signal,
  );
  throwIfAborted(options.signal);
  const allDbIds = new Set((existingIds.results ?? []).map((row) => row.stablecoin_id));
  const orphanIds = [...computeStressSignalPruneIds(allDbIds, eligibleIds)];

  return deleteScopedRows(
    db,
    (inClauseSql) =>
      // SAFETY: validated against DEWS_TABLES allowlist above.
      `/* pharos:dews:orphan-delete:${table} */ DELETE FROM ${table} WHERE stablecoin_id IN (${inClauseSql})`,
    orphanIds,
    options.signal,
  );
}

async function deleteCurrentStressSignalRowsForIds(
  db: D1Database,
  stablecoinIds: Iterable<string>,
  signal?: AbortSignal,
): Promise<number> {
  return deleteScopedRows(
    db,
    (inClauseSql) => `/* pharos:dews:stress-current-delete */ DELETE FROM stress_signals WHERE stablecoin_id IN (${inClauseSql})`,
    stablecoinIds,
    signal,
  );
}

async function deleteLatestStressSignalRowsForIds(
  db: D1Database,
  stablecoinIds: Iterable<string>,
  signal?: AbortSignal,
): Promise<number> {
  return deleteScopedRows(
    db,
    (inClauseSql) => `/* pharos:dews:stress-latest-delete */ DELETE FROM stress_signals_latest WHERE stablecoin_id IN (${inClauseSql})`,
    stablecoinIds,
    signal,
  );
}

function buildStressSignalsEnvelope(result: DewsComputedRow): string {
  const divergence = result.signals.diverg;
  const current = divergence?.currentDivergenceValue;
  return JSON.stringify({
    // Legacy readers use only value/available. The clocked reference component is retained separately.
    signals: divergence?.referenceCarried === true ? {
      ...result.signals,
      diverg: {
        ...divergence,
        value: current ?? 0,
        available: current != null,
        ...(current == null ? { unavailableReason: "reference-market-closed" } : {}),
      },
    } : result.signals,
    amplifiers: result.amplifiers,
    baseScore: result.baseScore,
    finalScore: result.finalScore,
    effectiveWeights: result.effectiveWeights,
    evidenceKinds: result.evidenceKinds,
    insufficientEvidenceReason: result.insufficientEvidenceReason,
    dataQualityScore: result.dataQualityScore,
    topContributors: result.topContributors,
    ...(result.sourceAges ? { sourceAges: result.sourceAges } : {}),
  });
}

function hasExactStablecoinIds(actual: ReadonlySet<string>, expected: ReadonlySet<string>): boolean {
  if (actual.size !== expected.size) return false;
  for (const stablecoinId of expected) {
    if (!actual.has(stablecoinId)) return false;
  }
  return true;
}

interface DailyStressHistoryRead {
  sequence: number;
  generation_at: number | null;
  recorded: number;
  stablecoin_id: string | null;
  observed_at: number | null;
}

interface DailyStressHistoryState {
  /** Rows of the day this run owns: frozen and quarantined rows are historical evidence outside its boundary. */
  ownedIds: Set<string>;
  /** No earlier generation left a ledger entry or a row of any kind. */
  untouched: boolean;
  /** Last claimed ledger sequence of the day. */
  sequence: number;
  /** Newest accepted clock of the day, whether or not any row carries a summary; null when none is known. */
  frontier: number | null;
  /** This exact generation is already folded. */
  recorded: boolean;
  /** Every row's identity and clock as read, in the form `DAILY_CLAIM_SQL` rebuilds. */
  roster: string;
}

/** One statement, so the ledger and the rows it describes come from the same snapshot. */
const DAILY_STATE_SQL = `SELECT /* pharos:dews:stress-history-daily-ids */
         ledger.sequence, ledger.generation_at, ledger.recorded, history.stablecoin_id, history.observed_at
    FROM (SELECT COALESCE(MAX(sequence), 0) AS sequence, MAX(generation_at) AS generation_at,
                 COALESCE(MAX(generation_at = ? AND digest = ?), 0) AS recorded
            FROM stress_signal_history_generations
           WHERE snapshot_date = ?) AS ledger
    LEFT JOIN stress_signal_history AS history ON history.snapshot_date = ?
   ORDER BY history.stablecoin_id`;

/**
 * Claims the next sequence only while the day's rows still match the ones read. A
 * pre-0331 Worker reseals without a ledger entry, so the sequence alone cannot see it.
 * On a mismatch the digest is NULL, and its NOT NULL constraint rolls back the batch.
 */
const DAILY_CLAIM_SQL = `/* pharos:dews:stress-history-generation-claim */
  INSERT INTO stress_signal_history_generations (snapshot_date, sequence, generation_at, digest)
  SELECT ?, ?, ?, CASE WHEN json_group_object(stablecoin_id, observed_at) = ? THEN ? END
    FROM (SELECT stablecoin_id, observed_at FROM stress_signal_history WHERE snapshot_date = ? ORDER BY stablecoin_id)`;
/** Either constraint of the claim: a taken sequence or a changed roster. */
const DAILY_CLAIM_REFUSED = "constraint failed: stress_signal_history_generations.";

function decodeDailyState(
  rows: readonly DailyStressHistoryRead[],
  quarantinedStablecoinIds: ReadonlySet<string> | undefined,
): DailyStressHistoryState {
  const ledger = rows[0];
  if (!ledger) throw new Error("DEWS daily history state is unreadable");
  const state: DailyStressHistoryState = {
    ownedIds: new Set(),
    untouched: ledger.sequence === 0 && ledger.stablecoin_id == null,
    sequence: ledger.sequence,
    frontier: ledger.generation_at,
    recorded: ledger.recorded === 1,
    roster: JSON.stringify(Object.fromEntries(rows.flatMap((row) => row.stablecoin_id == null ? [] : [[row.stablecoin_id, row.observed_at]]))),
  };
  for (const { stablecoin_id: id, observed_at: clock } of rows) {
    if (id == null) continue;
    // A pre-0331 Worker leaves no ledger entry, so its seals still move the frontier.
    if (clock != null) state.frontier = Math.max(state.frontier ?? 0, clock);
    if (!WORKER_FROZEN_IDS.has(id) && !quarantinedStablecoinIds?.has(id)) state.ownedIds.add(id);
  }
  return state;
}

// Peak order: higher score, then earlier clock, so an equal-score payload change
// keeps the original envelope and folding order does not matter. Comparisons with
// an unknown (NULL) side are NULL, so an unknown summary never gains a peak.
const DAILY_PEAK_WINS = `(incoming.score > daily.max_score
  OR (incoming.score = daily.max_score AND generation.at < daily.max_observed_at))`;
const DAILY_FIRST_ALERT_WINS = `(daily.sample_count IS NOT NULL AND incoming.alert_band IS NOT NULL
  AND (daily.first_alert_at IS NULL OR generation.at < daily.first_alert_at))`;
const DAILY_SEAL_CHANGES = `(daily.score IS NOT incoming.score OR daily.band IS NOT incoming.band
  OR daily.signals_json IS NOT incoming.signals_json)`;

function pickIncoming(predicate: string, columns: Readonly<Record<string, string>>): string {
  return Object.entries(columns)
    .map(([column, source]) => `${column} = CASE WHEN ${predicate} THEN ${source} ELSE daily.${column} END`)
    .join(", ");
}

/** Sealed columns stay out of this SET list, so neither rollback guard sees a plain fold. */
const DAILY_FOLD_ASSIGNMENTS = [
  pickIncoming(DAILY_PEAK_WINS, {
    max_score: "incoming.score", max_band: "incoming.band", max_observed_at: "generation.at", max_signals_json: "incoming.signals_json",
  }),
  pickIncoming(DAILY_FIRST_ALERT_WINS, { first_alert_at: "generation.at", first_alert_band: "incoming.alert_band" }),
  "sample_count = daily.sample_count + 1",
].join(", ");
const DAILY_RESEAL_ASSIGNMENTS = [
  pickIncoming(DAILY_SEAL_CHANGES, {
    score: "incoming.score", band: "incoming.band", signals_json: "incoming.signals_json", observed_at: "generation.at",
  }),
  DAILY_FOLD_ASSIGNMENTS,
].join(", ");

interface DailyIncomingRow {
  stablecoinId: string;
  score: number;
  band: string;
  signalsJson: string;
  alertBand: string | null;
}

/** UPDATE-only: a generation can change a row that exists, but never bring back one that left. */
function prepareDailyUpdates(
  db: D1Database,
  snapshotDate: number,
  clock: number | null,
  rows: readonly DailyIncomingRow[],
  reseal: boolean,
): D1PreparedStatement[] {
  // Two shared binds, then five per row: nineteen rows (97 binds) per statement.
  return chunkArray(rows, Math.floor((D1_MAX_BOUND_PARAMETERS - 2) / 5)).map((chunk) =>
    db
      .prepare(
        `/* pharos:dews:stress-history-daily-update */
         WITH generation(snapshot_date, at) AS (VALUES (?, ?)),
           incoming(stablecoin_id, score, band, signals_json, alert_band) AS (VALUES ${chunk.map(() => "(?, ?, ?, ?, ?)").join(", ")})
         UPDATE stress_signal_history AS daily
            SET ${reseal ? DAILY_RESEAL_ASSIGNMENTS : DAILY_FOLD_ASSIGNMENTS}
           FROM generation, incoming
          WHERE daily.stablecoin_id = incoming.stablecoin_id AND daily.snapshot_date = generation.snapshot_date
            AND (daily.sample_count IS NOT NULL${reseal ? ` OR ${DAILY_SEAL_CHANGES}` : ""})`,
      )
      .bind(snapshotDate, clock, ...chunk.flatMap((row) => [row.stablecoinId, row.score, row.band, row.signalsJson, row.alertBand])),
  );
}

/** Remove departed rows and insert joiners. Only the day's first generation can start a summary. */
function prepareDailyMembership(
  db: D1Database,
  snapshotDate: number,
  clock: number | null,
  rows: readonly DailyIncomingRow[],
  day: DailyStressHistoryState,
  expectedIds: ReadonlySet<string>,
): D1PreparedStatement[] {
  const departures = chunkArray([...day.ownedIds].filter((id) => !expectedIds.has(id))).map((ids) =>
    db
      .prepare(
        `/* pharos:dews:stress-history-daily-replace */
         DELETE FROM stress_signal_history
          WHERE snapshot_date = ? AND stablecoin_id IN (${buildInClause(ids).sql})`,
      )
      .bind(snapshotDate, ...ids),
  );
  const joiners = rows.filter((row) => !day.ownedIds.has(row.stablecoinId)).map((row) => [
    row.stablecoinId, snapshotDate, row.score, row.band, row.signalsJson, clock,
    ...(day.untouched && clock != null
      ? [row.score, row.band, clock, row.signalsJson, row.alertBand && clock, row.alertBand, 1]
      : [null, null, null, null, null, null, null]),
  ]);
  return [...departures, ...prepareMultiRowInsertStatements(
    db,
    `/* pharos:dews:stress-history-daily-seal */
       INSERT INTO stress_signal_history
         (stablecoin_id, snapshot_date, score, band, signals_json, observed_at,
          max_score, max_band, max_observed_at, max_signals_json,
          first_alert_at, first_alert_band, sample_count)`,
    joiners,
  )];
}

/**
 * Record one accepted generation in the day's history. Two contracts share a row:
 *
 * - Seal (`score`, `band`, `signals_json`, `observed_at`): the day's first accepted
 *   values, rewritten only when accepted membership changes. PSI replay, the digest
 *   and public history read it.
 * - Summary (migration 0331): peak envelope, first ALERT+ reading and sample count
 *   over the folded generations. Only the day's first generation starts it, so a
 *   coin that joins (or departs and returns) later keeps an unknown summary, as do
 *   rows written before 0331.
 *
 * The accepted cohort owns the day: departed rows leave with their summary, while
 * frozen and quarantined rows stay untouched. A generation older than the day's
 * frontier, or without a clock once a frontier exists, cannot change membership or a
 * seal; a clocked one still folds into the rows that exist. An `observedAt` outside
 * `snapshotDate`'s UTC day is unknown: it seals with a NULL clock and folds nothing.
 *
 * `stress_signal_history_generations` is the day's ledger: clock and payload digest
 * identify a generation, so a replay folds once while distinct late or same-second
 * generations each count. Every write claims the next sequence in its own atomic
 * batch, and the claim also requires the rows' membership and clocks to be the ones
 * read. If another generation was recorded, or a pre-0331 Worker resealed the day,
 * after the read, the whole batch rolls back and the decision is made again from
 * current state.
 */
export async function reconcileDailyDewsHistorySnapshot(
  db: D1Database,
  results: DewsComputedRow[],
  snapshotDate: number,
  signal?: AbortSignal,
  quarantinedStablecoinIds?: ReadonlySet<string>,
  observedAt: number | null = null,
): Promise<{ rewritten: boolean; previousOwnedRowCount: number; sealedRowCount: number }> {
  if (results.length === 0) {
    return { rewritten: false, previousOwnedRowCount: 0, sealedRowCount: 0 };
  }

  const expectedIds = new Set(results.map((result) => result.stablecoinId));
  if (expectedIds.size !== results.length) {
    throw new Error("DEWS daily snapshot contains duplicate stablecoin identities");
  }

  const clock = observedAt != null && Number.isInteger(observedAt) &&
    observedAt >= snapshotDate && observedAt < snapshotDate + DAY_SECONDS ? observedAt : null;
  const rows: DailyIncomingRow[] = results.map((result) => ({
    stablecoinId: result.stablecoinId,
    score: result.score,
    band: result.band,
    signalsJson: buildStressSignalsEnvelope(result),
    alertBand: isDewsAlertBand(result.band) ? result.band : null,
  }));
  const digest = await sha256Hex(JSON.stringify([...rows].sort((a, b) => (a.stablecoinId < b.stablecoinId ? -1 : 1))));
  const prepareStateRead = () => db.prepare(DAILY_STATE_SQL).bind(clock, digest, snapshotDate, snapshotDate);

  for (let attempt = 1; ; attempt++) {
    const read = await runWithOverloadRetry(() => prepareStateRead().all<DailyStressHistoryRead>(), 3, signal);
    throwIfAborted(signal);
    const day = decodeDailyState(read.results, quarantinedStablecoinIds);
    const late = day.frontier != null && (clock == null || clock < day.frontier);
    const reseal = !late && !hasExactStablecoinIds(day.ownedIds, expectedIds);
    const unchanged = { rewritten: false, previousOwnedRowCount: day.ownedIds.size, sealedRowCount: day.ownedIds.size };
    if (day.recorded || (clock == null && !reseal)) return unchanged;

    const claim = db.prepare(DAILY_CLAIM_SQL).bind(snapshotDate, day.sequence + 1, clock, day.roster, digest, snapshotDate);
    const expiredLedger = db
      .prepare("/* pharos:dews:stress-history-generation-prune */ DELETE FROM stress_signal_history_generations WHERE snapshot_date < ?")
      .bind(snapshotDate - DAILY_HISTORY_RETENTION_SEC);
    const updates = day.untouched ? [] : prepareDailyUpdates(db, snapshotDate, clock, rows, reseal);
    const membership = reseal ? prepareDailyMembership(db, snapshotDate, clock, rows, day, expectedIds) : [];
    let committed: D1Result[];
    try {
      committed = await executeAtomicBatch(
        db, [claim, expiredLedger, ...updates, ...membership, prepareStateRead()], { signal, returnResults: true },
      );
    } catch (error) {
      if (attempt < MAX_DAILY_CLAIM_ATTEMPTS && String(error).includes(DAILY_CLAIM_REFUSED)) continue;
      throw error;
    }
    if (!reseal) return unchanged;

    // Read back inside the same transaction, so a later generation cannot look like a failed seal.
    const sealed = decodeDailyState((committed.at(-1)?.results ?? []) as DailyStressHistoryRead[], quarantinedStablecoinIds);
    if (!hasExactStablecoinIds(sealed.ownedIds, expectedIds)) {
      throw new Error(
        `DEWS daily snapshot identity mismatch: sealed ${sealed.ownedIds.size}/${expectedIds.size} rows for ${snapshotDate}`,
      );
    }
    return { rewritten: true, previousOwnedRowCount: day.ownedIds.size, sealedRowCount: sealed.ownedIds.size };
  }
}

async function writeDewsGenerationRows(
  db: D1Database,
  target: keyof typeof DEWS_GENERATION_ROW_TARGETS,
  results: DewsComputedRow[],
  nowSec: number,
  signal?: AbortSignal,
): Promise<void> {
  if (results.length === 0) return;
  const spec = DEWS_GENERATION_ROW_TARGETS[target];
  const stmts = results.map((result) =>
    db
      .prepare(spec.sql)
      .bind(
        result.stablecoinId,
        nowSec,
        result.score,
        result.band,
        buildStressSignalsEnvelope(result),
        ...(spec.includeUpdatedAt ? [nowSec] : []),
      ),
  );
  await batchExecute(db, stmts, { signal });
}

async function readStressSignalIdsForGeneration(
  db: D1Database,
  table: "stress_signal_publication_rows" | "stress_signals_latest",
  nowSec: number,
  signal?: AbortSignal,
): Promise<Set<string>> {
  const rows = await runWithOverloadRetry(() =>
    db
      .prepare(
        table === "stress_signal_publication_rows"
          ? "SELECT /* pharos:dews:publication-generation-ids */ stablecoin_id FROM stress_signal_publication_rows WHERE computed_at = ?"
          : "SELECT /* pharos:dews:stress-latest-generation-ids */ stablecoin_id FROM stress_signals_latest WHERE computed_at = ?",
      )
      .bind(nowSec)
      .all<{ stablecoin_id: string }>(),
    3,
    signal,
  );
  throwIfAborted(signal);
  return new Set(rows.results.map((row) => row.stablecoin_id));
}

/**
 * Ledger a generation that was computed but deliberately not published, so the
 * withheld cycle and the sources that caused it stay visible to publication
 * health instead of disappearing behind an unchanged pointer.
 */
async function recordWithheldDewsGeneration(
  db: D1Database,
  nowSec: number,
  candidateRows: number,
  degradedSources: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  await runWithOverloadRetry(() =>
    db
      .prepare(
        `/* pharos:dews:publication-generation-withheld */
         INSERT INTO surface_publication_generations
           (surface, generation_id, started_at, state, candidate_rows, expected_rows, failure_reason)
         VALUES ('dews', ?, ?, 'rejected', ?, ?, ?)
         ON CONFLICT(surface, generation_id) DO NOTHING`,
      )
      .bind(`dews:${nowSec}`, nowSec, candidateRows, candidateRows, `degraded-sources:${degradedSources.join(",")}`)
      .run(),
    3,
    signal,
  );
  throwIfAborted(signal);
}

export async function persistDewsResults(params: {
  db: D1Database;
  results: DewsComputedRow[];
  eligibleIds: Set<string>;
  noCurrentSupplyIds?: string[];
  quarantinedStablecoinIds?: string[];
  degradedSources: readonly string[];
  nowSec: number;
  signal?: AbortSignal;
}): Promise<{
  rowsDropped: number;
  rowsRetiredCurrent: number;
  currentGenerationRows: number;
  latestGenerationRows: number | null;
  publicationPointerWritten: boolean;
  publishedGeneration: number | null;
}> {
  const publicationWithheld = params.degradedSources.length > 0;
  throwIfAborted(params.signal);
  if (params.results.length > 0) {
    // A withheld generation still advances `stress_signals_latest`, so an
    // accepted generation must compare its band/score with the last *published*
    // row (the tape only joins published generations). Withheld runs keep
    // comparing with latest so their diagnostic sample still records a change.
    const historyChangePredicate = publicationWithheld
      ? `OR EXISTS (
                    SELECT 1 FROM stress_signals_latest latest
                     WHERE latest.stablecoin_id = ?
                       AND (latest.band != ? OR ABS(latest.score - ?) >= 1)
                  )`
      : `OR EXISTS (
                    SELECT 1 FROM stress_signals published
                    JOIN surface_publication_generations publication
                      ON publication.surface = 'dews'
                     AND publication.generation_id = 'dews:' || CAST(published.computed_at AS TEXT)
                     AND publication.state = 'published'
                     WHERE published.stablecoin_id = ?
                       AND published.computed_at = (
                             SELECT MAX(candidate.computed_at)
                               FROM stress_signals candidate
                               JOIN surface_publication_generations candidate_publication
                                 ON candidate_publication.surface = 'dews'
                                AND candidate_publication.generation_id = 'dews:' || CAST(candidate.computed_at AS TEXT)
                                AND candidate_publication.state = 'published'
                              WHERE candidate.stablecoin_id = ?
                           )
                       AND (published.band != ? OR ABS(published.score - ?) >= 1)
                  )`;
    const stmts = params.results.map((result) =>
      params.db
        .prepare(
          `/* pharos:dews:stress-history-sparse-insert */
           INSERT OR IGNORE INTO stress_signals (stablecoin_id, computed_at, score, band, signals_json)
           SELECT ?, ?, ?, ?, ?
            WHERE NOT EXISTS (
                    SELECT 1 FROM stress_signals history
                     WHERE history.stablecoin_id = ?
                       AND history.computed_at > ?
                  )
               OR NOT EXISTS (
                    SELECT 1 FROM stress_signals_latest latest
                     WHERE latest.stablecoin_id = ?
                  )
               ${historyChangePredicate}`,
        )
        .bind(
          result.stablecoinId,
          params.nowSec,
          result.score,
          result.band,
          buildStressSignalsEnvelope(result),
          result.stablecoinId,
          params.nowSec - 60 * 60,
          result.stablecoinId,
          ...(publicationWithheld
            ? [result.stablecoinId, result.band, result.score]
            : [result.stablecoinId, result.stablecoinId, result.band, result.score]),
        ),
    );
    await batchExecute(params.db, stmts, { signal: params.signal });
    throwIfAborted(params.signal);
    if (!publicationWithheld) {
      await writeDewsGenerationRows(params.db, "publication", params.results, params.nowSec, params.signal);
    }
    await writeDewsGenerationRows(params.db, "latest", params.results, params.nowSec, params.signal);
  }
  const computedIds = new Set(params.results.map((result) => result.stablecoinId));
  const noCurrentSupplyIds = (params.noCurrentSupplyIds ?? []).filter(
    (stablecoinId) => params.eligibleIds.has(stablecoinId) && !computedIds.has(stablecoinId),
  );
  const rowsRetiredCurrent = await deleteCurrentStressSignalRowsForIds(params.db, noCurrentSupplyIds, params.signal);
  await deleteLatestStressSignalRowsForIds(params.db, noCurrentSupplyIds, params.signal);
  const quarantinedStablecoinIds = new Set((params.quarantinedStablecoinIds ?? []).filter(
    (stablecoinId) => params.eligibleIds.has(stablecoinId) && !computedIds.has(stablecoinId),
  ));
  await deleteLatestStressSignalRowsForIds(params.db, quarantinedStablecoinIds, params.signal);

  let rowsDropped = rowsRetiredCurrent;
  if (params.eligibleIds.size > 0) {
    rowsDropped += await deleteOrphansForTable(params.db, "stress_signals", params.eligibleIds, {
      signal: params.signal,
    });
    rowsDropped += await deleteOrphansForTable(params.db, "stress_signals_latest", params.eligibleIds, {
      signal: params.signal,
    });
    rowsDropped += await deleteOrphansForTable(params.db, "stress_signal_history", params.eligibleIds, {
      signal: params.signal,
    });
  }

  // One JSON bind keeps a growing frozen roster clear of D1's 100-bind ceiling.
  const frozenIdsJson = JSON.stringify([...WORKER_FROZEN_IDS]);
  const frozenClause = "AND stablecoin_id NOT IN (SELECT value FROM json_each(?))";

  const oldSignals = await runWithOverloadRetry(() =>
    params.db
      .prepare(`/* pharos:dews:stress-current-prune-old */
        WITH RECURSIVE ids(stablecoin_id) AS (
          SELECT MIN(stablecoin_id) FROM stress_signals
          UNION ALL
          SELECT (SELECT MIN(stablecoin_id) FROM stress_signals WHERE stablecoin_id > ids.stablecoin_id)
            FROM ids WHERE ids.stablecoin_id IS NOT NULL
        )
        DELETE FROM stress_signals WHERE rowid IN (
          SELECT s.rowid FROM ids CROSS JOIN stress_signals s
           WHERE ids.stablecoin_id IS NOT NULL ${frozenClause.replace("AND stablecoin_id", "AND ids.stablecoin_id")}
             AND s.stablecoin_id = ids.stablecoin_id AND s.computed_at < ?
        )`)
      .bind(frozenIdsJson, params.nowSec - 7 * DAY_SECONDS)
      .run(),
    3,
    params.signal,
  );
  rowsDropped += oldSignals.meta?.changes ?? 0;

  const oldHistory = await runWithOverloadRetry(() =>
    params.db
      .prepare(`/* pharos:dews:stress-history-prune-old */ DELETE FROM stress_signal_history WHERE rowid IN (
        SELECT rowid FROM stress_signal_history WHERE snapshot_date < ? ${frozenClause} LIMIT ?)`)
      .bind(params.nowSec - DAILY_HISTORY_RETENTION_SEC, frozenIdsJson, STRESS_HISTORY_PRUNE_RUN_ROWS)
      .run(),
    3,
    params.signal,
  );
  rowsDropped += oldHistory.meta?.changes ?? 0;

  let currentGenerationRows = 0;
  let latestGenerationRows: number | null = null;
  let publicationPointerWritten = false;
  let publishedGeneration: number | null = null;
  if (params.results.length > 0 && publicationWithheld) {
    await recordWithheldDewsGeneration(
      params.db,
      params.nowSec,
      params.results.length,
      params.degradedSources,
      params.signal,
    );
  } else if (params.results.length > 0) {
    const currentGenerationIds = await readStressSignalIdsForGeneration(
      params.db,
      "stress_signal_publication_rows",
      params.nowSec,
      params.signal,
    );
    currentGenerationRows = currentGenerationIds.size;
    const latestGenerationIds = await readStressSignalIdsForGeneration(
      params.db,
      "stress_signals_latest",
      params.nowSec,
      params.signal,
    );
    latestGenerationRows = latestGenerationIds.size;
    const expectedRows = params.results.length;
    if (currentGenerationRows !== expectedRows) {
      throw new Error(
        `DEWS publication incomplete: stress_signal_publication_rows has ${currentGenerationRows}/${expectedRows} rows for ${params.nowSec}`,
      );
    }
    if (latestGenerationRows !== expectedRows) {
      throw new Error(
        `DEWS publication incomplete: stress_signals_latest has ${latestGenerationRows}/${expectedRows} rows for ${params.nowSec}`,
      );
    }
    if (computedIds.size !== expectedRows
      || !hasExactStablecoinIds(currentGenerationIds, computedIds)
      || !hasExactStablecoinIds(latestGenerationIds, computedIds)) {
      throw new Error(`DEWS publication identity mismatch for ${params.nowSec}`);
    }
    const pointerWrite = await writeDewsPublishedGeneration(
      params.db,
      params.nowSec,
      params.results.map((result) => result.stablecoinId),
      params.signal,
    );
    publicationPointerWritten = pointerWrite.written;
    publishedGeneration = pointerWrite.written ? params.nowSec : null;
    if (pointerWrite.written) {
      await runWithOverloadRetry(() =>
        params.db
          .prepare(
            `/* pharos:dews:publication-generation-retention */
             DELETE FROM stress_signal_publication_rows
              WHERE computed_at < (
                SELECT MIN(computed_at)
                  FROM (
                    SELECT DISTINCT computed_at
                      FROM stress_signal_publication_rows
                     ORDER BY computed_at DESC
                     LIMIT 2
                  )
              )`,
          )
          .run(),
        3,
        params.signal,
      );
    }
  }

  if (publicationPointerWritten) {
    throwIfAborted(params.signal);
    await writeFreshnessSentinel(params.db, "dews", params.nowSec, `dews:${params.nowSec}`, params.signal);
    // History failure is visible to the caller, but cannot undo or invalidate
    // the already accepted current generation, ledger proof or freshness.
    const todayMidnight = startOfUtcDaySec(new Date(params.nowSec * 1000));
    const dailySnapshot = await reconcileDailyDewsHistorySnapshot(
      params.db,
      params.results,
      todayMidnight,
      params.signal,
      quarantinedStablecoinIds,
      params.nowSec,
    );
    if (dailySnapshot.rewritten) {
      logWorkerEventArgs("lib", "info",
        `[dews] Reconciled daily snapshot (${dailySnapshot.previousOwnedRowCount} -> ${dailySnapshot.sealedRowCount}) for ${formatUtcDateOnly(new Date(todayMidnight * 1000))}`,
      );
    }
  }

  return {
    rowsDropped,
    rowsRetiredCurrent,
    currentGenerationRows,
    latestGenerationRows,
    publicationPointerWritten,
    publishedGeneration,
  };
}
