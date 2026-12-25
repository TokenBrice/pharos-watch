import { logWorkerEventArgs } from "../structured-log";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { WORKER_FROZEN_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { throwIfAborted } from "../abort";
import {
  batchExecute,
  executeAtomicBatch,
  deleteScopedRows,
  prepareMultiRowInsertStatements,
} from "../db";
import { writeFreshnessSentinel } from "../db-cache";
import { sha256Hex } from "../hash";
import { runWithOverloadRetry } from "../d1-overload-retry";
import { writeDewsPublishedGeneration } from "../dews-publication-pointer";
import type { DewsComputedRow } from "./contracts";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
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

/**
 * A repeated generation (same clock and payload) gets a NULL digest, so the NOT NULL
 * constraint rolls back its whole batch and the day counts it once.
 */
const DAILY_CLAIM_SQL = `/* pharos:dews:stress-history-generation-claim */
  INSERT INTO stress_signal_history_generations (snapshot_date, sequence, generation_at, digest)
  SELECT ?, COALESCE(MAX(sequence), 0) + 1, ?,
         CASE WHEN COALESCE(MAX(generation_at = ? AND digest = ?), 0) = 0 THEN ? END
    FROM stress_signal_history_generations WHERE snapshot_date = ?`;
const DAILY_GENERATION_REPEATED = "NOT NULL constraint failed: stress_signal_history_generations.digest";

function takeIncoming(wins: string, columns: readonly string[]): string {
  return columns.map((column) => `${column} = CASE WHEN ${wins} THEN excluded.${column} ELSE daily.${column} END`).join(", ");
}

// Each rule compares the stored row with the incoming one, so a late generation cannot
// replace a newer close. With equal clocks the first close stays, because the 0325 trigger clears
// a clock whose payload changes. A comparison with an unknown (NULL) summary is NULL: it stays unknown.
const DAILY_FOLD_SQL = `ON CONFLICT(stablecoin_id, snapshot_date) DO UPDATE SET
  ${takeIncoming("daily.observed_at IS NULL OR excluded.observed_at > daily.observed_at",
    ["score", "band", "signals_json", "observed_at"])},
  ${takeIncoming(`excluded.max_score > daily.max_score
    OR (excluded.max_score = daily.max_score AND excluded.max_observed_at < daily.max_observed_at)`,
    ["max_score", "max_band", "max_observed_at", "max_signals_json"])},
  ${takeIncoming(`daily.sample_count IS NOT NULL
    AND (daily.first_alert_at IS NULL OR excluded.first_alert_at < daily.first_alert_at)`,
    ["first_alert_at", "first_alert_band"])},
  sample_count = daily.sample_count + 1`;

/**
 * Fold one accepted generation into its UTC day. Two contracts share a row:
 *
 * - Close (`score`, `band`, `signals_json`, `observed_at`): the coin's newest accepted
 *   reading of the day. PSI replay and public history read it.
 * - Summary (migration 0331): peak envelope, first ALERT+ reading and the number of
 *   generations that scored the coin. It stays unknown (NULL) on rows from before 0331
 *   and on rows that an older Worker rewrote.
 *
 * A generation touches only the coins it scored. A coin that leaves the accepted list
 * keeps its row and folds on when it returns; one that joins late starts with its first
 * generation. A `sample_count` below the day's ledger rows marks a partly observed day.
 */
export async function reconcileDailyDewsHistorySnapshot(
  db: D1Database,
  results: readonly DewsComputedRow[],
  observedAt: number,
  signal?: AbortSignal,
): Promise<void> {
  const snapshotDate = bucketUnixSecondsToUtcDay(observedAt);
  const rows = results
    .map((result) => ({ id: result.stablecoinId, score: result.score, band: result.band, signalsJson: buildStressSignalsEnvelope(result) }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const digest = await sha256Hex(JSON.stringify(rows));
  try {
    // No later run repeats this reading, so outlast a transient D1 error. The claim makes a
    // replay safe when it is unknown whether the first attempt committed.
    await executeAtomicBatch(db, [
      db.prepare(DAILY_CLAIM_SQL).bind(snapshotDate, observedAt, observedAt, digest, digest, snapshotDate),
      db
        .prepare("/* pharos:dews:stress-history-generation-prune */ DELETE FROM stress_signal_history_generations WHERE snapshot_date < ?")
        .bind(snapshotDate - DAILY_HISTORY_RETENTION_SEC),
      ...prepareMultiRowInsertStatements(
        db,
        `/* pharos:dews:stress-history-daily-fold */
         INSERT INTO stress_signal_history AS daily
           (stablecoin_id, snapshot_date, score, band, signals_json, observed_at,
            max_score, max_band, max_observed_at, max_signals_json,
            first_alert_at, first_alert_band, sample_count)`,
        rows.map(({ id, score, band, signalsJson }) => [
          id, snapshotDate, score, band, signalsJson, observedAt,
          score, band, observedAt, signalsJson,
          ...(isDewsAlertBand(band) ? [observedAt, band] : [null, null]), 1,
        ]),
        DAILY_FOLD_SQL,
      ),
    ], { signal, waitOutResourceWindow: true, allowDocumentedResetErrors: true });
  } catch (error) {
    if (!String(error).includes(DAILY_GENERATION_REPEATED)) throw error;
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
      try {
        // First after the pointer, because a later run repeats the steps below but not this reading.
        // History failure is visible to the caller, but cannot undo the accepted
        // generation or ledger proof. Only an aborted run also skips the steps below.
        await reconcileDailyDewsHistorySnapshot(params.db, params.results, params.nowSec, params.signal);
      } catch (error) {
        // A later failure below would replace this error.
        logWorkerEventArgs("lib", "error", "[dews] Daily history write failed after publication:", error);
        throw error;
      } finally {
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
        await writeFreshnessSentinel(params.db, "dews", params.nowSec, `dews:${params.nowSec}`, params.signal);
      }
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
