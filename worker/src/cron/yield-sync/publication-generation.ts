import {
  YIELD_METHODOLOGY_CHANGELOG_PATH,
  YIELD_METHODOLOGY_VERSION,
  YIELD_METHODOLOGY_VERSION_LABEL,
} from "@shared/lib/methodology-versions/yield.generated";
import {
  buildMethodologyEnvelope,
} from "../../lib/api-methodology";
import {
  type YieldPublicationMetadata,
} from "@shared/types/yield";
import {
  batchExecute,
} from "../../lib/db";
import {
  runWithOverloadRetry,
} from "../../lib/d1-overload-retry";
import {
  getCache,
} from "../../lib/db-cache";
import {
  logWorkerEvent,
} from "../../lib/structured-log";

export function buildYieldMethodology(asOf: number) {
  return buildMethodologyEnvelope({
    version: YIELD_METHODOLOGY_VERSION,
    versionLabel: YIELD_METHODOLOGY_VERSION_LABEL,
    currentVersion: YIELD_METHODOLOGY_VERSION,
    currentVersionLabel: YIELD_METHODOLOGY_VERSION_LABEL,
    changelogPath: YIELD_METHODOLOGY_CHANGELOG_PATH,
    asOf,
  });
}

export function buildYieldPublicationGenerationId(startSec: number): string {
  return `yield-${startSec}-${crypto.randomUUID()}`;
}

function buildYieldPublicationMetadata(params: {
  generationId: string;
  startSec: number;
  status: YieldPublicationMetadata["status"];
}): YieldPublicationMetadata {
  return {
    generationId: params.generationId,
    updatedAt: params.startSec,
    cutoffAt: params.startSec,
    schemaVersion: 1,
    status: params.status,
  };
}

export function attachYieldPublicationMetadata<
  T extends {
    rankings?: Array<Record<string, unknown>>;
    updatedAt?: number;
    methodology?: unknown;
  },
>(
  payload: T,
  params: {
    generationId: string;
    startSec: number;
    status: YieldPublicationMetadata["status"];
  },
): T & { publication: YieldPublicationMetadata } {
  const updatedAt = typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt)
    ? payload.updatedAt
    : params.startSec;
  return {
    ...payload,
    methodology: payload.methodology ?? buildYieldMethodology(updatedAt),
    publication: buildYieldPublicationMetadata(params),
    rankings: Array.isArray(payload.rankings)
      ? payload.rankings.map((ranking, index) => ({
          ...ranking,
          publicationGenerationId: params.generationId,
          publishedRank: index + 1,
        }))
      : payload.rankings,
  };
}

export async function stageYieldPublicationGeneration(
  db: D1Database,
  params: {
    generationId: string;
    startSec: number;
    rankingCount: number;
    sourceRowCount: number;
    bestRowCount: number;
    rowsRejected: number;
    divergenceFlags: number;
    sourceSwitches: number;
  },
  signal?: AbortSignal,
): Promise<void> {
  const metadataJson = JSON.stringify({
    rowsRejected: params.rowsRejected,
    divergenceFlags: params.divergenceFlags,
    sourceSwitches: params.sourceSwitches,
  });
  let attempts = 0;
  try {
    await runWithOverloadRetry(
      () => {
        attempts += 1;
        return db
          .prepare(
            `INSERT INTO yield_publication_generations (
              generation_id, started_at, state, cache_key, ranking_updated_at, ranking_count,
              source_row_count, best_row_count, decision_count, metadata_json, created_at
            ) VALUES (?, ?, 'staged', 'yield-rankings', ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            params.generationId,
            params.startSec,
            params.startSec,
            params.rankingCount,
            params.sourceRowCount,
            params.bestRowCount,
            params.bestRowCount,
            metadataJson,
            params.startSec,
          )
          .run();
      },
      3,
      signal,
    );
  } catch (error) {
    // Only on a retry after a transient lost-response error can a UNIQUE
    // constraint represent our own committed attempt 1; verify exact match and
    // fail closed for any conflicting metadata, terminal state, or attempt-1 collision.
    if (attempts <= 1 || !String(error).includes("UNIQUE constraint failed")) {
      throw error;
    }
    const existing = await runWithOverloadRetry(
      () => db
        .prepare(
          `SELECT state, started_at, cache_key, ranking_updated_at, ranking_count,
                  source_row_count, best_row_count, decision_count, metadata_json, created_at
             FROM yield_publication_generations
            WHERE generation_id = ?`,
        )
        .bind(params.generationId)
        .first<{
          state: string;
          started_at: number;
          cache_key: string;
          ranking_updated_at: number;
          ranking_count: number;
          source_row_count: number;
          best_row_count: number;
          decision_count: number;
          metadata_json: string | null;
          created_at: number;
        }>(),
      3,
      signal,
    );
    if (
      existing
      && existing.state === "staged"
      && Number(existing.started_at) === params.startSec
      && existing.cache_key === "yield-rankings"
      && Number(existing.ranking_updated_at) === params.startSec
      && Number(existing.ranking_count) === params.rankingCount
      && Number(existing.source_row_count) === params.sourceRowCount
      && Number(existing.best_row_count) === params.bestRowCount
      && Number(existing.decision_count) === params.bestRowCount
      && existing.metadata_json === metadataJson
      && Number(existing.created_at) === params.startSec
    ) {
      return;
    }
    throw error;
  }
}

export async function finalizeYieldPublicationGeneration(
  db: D1Database,
  params: {
    generationId: string;
    state: "published" | "failed";
    timestamp: number;
    reason?: string;
  },
): Promise<void> {
  const rowState = params.state;
  const generationStmt =
    params.state === "published"
      ? db
          .prepare(
            `UPDATE yield_publication_generations
             SET state = 'published', published_at = ?, failed_at = NULL, failure_reason = NULL
             WHERE generation_id = ?
               AND EXISTS (SELECT 1 FROM cache WHERE key = 'yield-rankings'
                 AND json_extract(value, '$.publication.generationId') = generation_id)`,
          )
          .bind(params.timestamp, params.generationId)
      : db
          .prepare(
            `UPDATE yield_publication_generations
             SET state = 'failed', failed_at = ?, failure_reason = ?
             WHERE generation_id = ? AND state = 'staged'
               AND NOT EXISTS (SELECT 1 FROM cache WHERE key = 'yield-rankings'
                 AND json_extract(value, '$.publication.generationId') = generation_id)`,
          )
          .bind(params.timestamp, params.reason ?? "publication-failed", params.generationId);

  await batchExecute(db, [
    generationStmt,
    db
      .prepare(`UPDATE yield_data SET publication_state = ? WHERE publication_generation_id = ?
        AND EXISTS (SELECT 1 FROM yield_publication_generations g
          WHERE g.generation_id = yield_data.publication_generation_id AND g.state = ?)`)
      .bind(rowState, params.generationId, rowState),
    db
      .prepare(`UPDATE yield_history SET publication_state = ? WHERE publication_generation_id = ?
        AND EXISTS (SELECT 1 FROM yield_publication_generations g
          WHERE g.generation_id = yield_history.publication_generation_id AND g.state = ?)`)
      .bind(rowState, params.generationId, rowState),
  ]);
}

export function parsePublishedYieldPublicationMetadata(
  cached: { value: string; updatedAt: number } | null,
): YieldPublicationMetadata | null {
  if (!cached) return null;
  try {
    const payload = JSON.parse(cached.value) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const publication = (payload as { publication?: unknown }).publication;
    if (!publication || typeof publication !== "object" || Array.isArray(publication)) return null;
    const generationId = (publication as { generationId?: unknown }).generationId;
    const status = (publication as { status?: unknown }).status;
    if (typeof generationId !== "string" || generationId.length === 0 || status !== "published") return null;
    const updatedAt = (publication as { updatedAt?: unknown }).updatedAt;
    const cutoffAt = (publication as { cutoffAt?: unknown }).cutoffAt;
    return {
      generationId,
      status: "published",
      updatedAt: typeof updatedAt === "number" && Number.isFinite(updatedAt) ? updatedAt : cached.updatedAt,
      cutoffAt: typeof cutoffAt === "number" && Number.isFinite(cutoffAt) ? cutoffAt : cached.updatedAt,
      schemaVersion: 1,
    };
  } catch {
    return null;
  }
}

export async function repairPublishedYieldGenerationFromCache(
  db: D1Database,
  timestamp: number,
): Promise<boolean> {
  const cached = await getCache(db, "yield-rankings");
  const publication = parsePublishedYieldPublicationMetadata(cached);
  if (!publication?.generationId) return false;
  const existingGeneration = await runWithOverloadRetry(
    () => db
      .prepare("SELECT state FROM yield_publication_generations WHERE generation_id = ?")
      .bind(publication.generationId)
      .first<{ state: string }>(),
    3,
  );
  // Publication writes the cache value and the generation state in one atomic
  // batch, so a row that already reads published needs no repair. Re-running the
  // published finalize would only restamp `published_at` with this run's clock,
  // making the admin ledger disagree with the published ranking age.
  if (existingGeneration?.state === "published") return true;
  logWorkerEvent({
    scope: "lib",
    level: "warn",
    event: "yield-generation-repaired",
    job: "sync-yield-data",
    message: "Cache holds a published yield generation whose row was not published; repairing state",
    metadata: { generationId: publication.generationId, previousState: existingGeneration?.state ?? null },
  });
  await finalizeYieldPublicationGeneration(db, {
    generationId: publication.generationId,
    state: "published",
    timestamp,
  });
  return true;
}
