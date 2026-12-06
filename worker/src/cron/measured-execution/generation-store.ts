import { executeAtomicBatch } from "../../lib/db";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { parseJson } from "../../lib/json-parse";
export const DEX_MEASURED_TARGET_SURFACE = "dex-measured-execution-targets";
export const DEX_MEASURED_QUOTE_SURFACE = "dex-measured-execution-quotes";
export const DEX_SHADOW_MEASURED_TARGET_SURFACE = "dex-shadow-measured-execution-targets";
export const DEX_SHADOW_MEASURED_QUOTE_SURFACE = "dex-shadow-measured-execution-quotes";

export const MEASURED_EXECUTION_STORAGE_FORMATS = ["row", "cohort-json"] as const;
export type MeasuredExecutionStorageFormat = (typeof MEASURED_EXECUTION_STORAGE_FORMATS)[number];
export const DEX_MEASURED_COHORT_STORAGE_FORMAT = "cohort-json" as const;

export function parsePersistedJson(value: string, context: string): unknown {
  const parsed = parseJson(value, { onFailure: () => undefined });
  if (!parsed.ok) throw new Error(`Invalid ${context}: ${parsed.message}`);
  return parsed.value;
}

export interface SurfaceGenerationRow {
  generation_id: string;
  state: string;
  started_at: number;
  published_at: number | null;
  expected_rows: number | null;
  published_rows: number | null;
  dependency_snapshot_json: string | null;
  validation_summary_json: string | null;
}

export interface MeasuredQuoteGenerationDependency {
  targetGenerationId?: string;
  targetCount?: number;
  persistedOutcomeCount?: number;
  omittedBudgetDeferredCount?: number;
  targetIdsSha256?: string;
  storageFormat?: MeasuredExecutionStorageFormat;
}

function isMeasuredExecutionStorageFormat(value: unknown): value is MeasuredExecutionStorageFormat {
  return typeof value === "string"
    && (MEASURED_EXECUTION_STORAGE_FORMATS as readonly string[]).includes(value);
}

function readStorageFormatFromMetadataJson(
  jsonText: string | null,
  context: string,
): MeasuredExecutionStorageFormat | undefined {
  if (jsonText == null) return undefined;
  const parsed = parsePersistedJson(jsonText, context);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid ${context}: expected a JSON object`);
  }
  const raw = (parsed as Record<string, unknown>).storageFormat;
  if (raw === undefined || raw === null) return undefined;
  if (!isMeasuredExecutionStorageFormat(raw)) {
    throw new Error(`Unsupported ${context} storage format: ${String(raw)}`);
  }
  return raw;
}

/**
 * Legacy row-format generations omit `storageFormat` and read back as `"row"`.
 * Unknown or conflicting markers fail closed so unreadable formats never masquerade as empty.
 */
export function resolveMeasuredExecutionStorageFormat(
  row: Pick<SurfaceGenerationRow, "validation_summary_json" | "dependency_snapshot_json">,
  context: string,
): MeasuredExecutionStorageFormat {
  const fromValidation = readStorageFormatFromMetadataJson(
    row.validation_summary_json,
    `${context} validation summary JSON`,
  );
  const fromDependency = readStorageFormatFromMetadataJson(
    row.dependency_snapshot_json,
    `${context} dependency JSON`,
  );
  if (fromValidation !== undefined && fromDependency !== undefined && fromValidation !== fromDependency) {
    throw new Error(
      `Torn ${context} storage format: validation=${fromValidation} dependency=${fromDependency}`,
    );
  }
  return fromValidation ?? fromDependency ?? "row";
}

export function measuredGenerationId(prefix: string, nowSec: number): string {
  const nonce = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  return `${prefix}-${nowSec}-${nonce}`;
}

export async function hashMeasuredTargetIds(targetIds: readonly string[]): Promise<string> {
  const canonical = JSON.stringify([...targetIds].sort());
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function buildDexMeasuredQuoteGenerationId(nowSec: number): string {
  return measuredGenerationId("dex-measured-quotes", nowSec);
}

export function buildDexShadowMeasuredQuoteGenerationId(nowSec: number): string {
  return measuredGenerationId("dex-shadow-measured-quotes", nowSec);
}

const SURFACE_GENERATION_COLUMNS = `SELECT generation_id, state, started_at, published_at, expected_rows, published_rows,
       dependency_snapshot_json, validation_summary_json
       FROM surface_publication_generations`;

export async function latestPublishedGeneration(
  db: D1Database,
  surface: string,
  signal?: AbortSignal,
): Promise<SurfaceGenerationRow | null> {
  return runWithOverloadRetry(
    () =>
      db
        .prepare(
          `${SURFACE_GENERATION_COLUMNS}
       WHERE surface = ? AND state = 'published'
       ORDER BY published_at DESC, started_at DESC
       LIMIT 1`,
        )
        .bind(surface)
        .first<SurfaceGenerationRow>(),
    3,
    signal,
  );
}

/**
 * Newest generation a consumer pinned to an earlier clock may read.
 *
 * A producer surface publishes on its own transport schedule, which can land
 * after a consumer's observation clock: the hourly DEX scoring run pins
 * `routeObservedAt` to its source slot while the measured-execution lane
 * publishes its cohort minutes later. A cohort that only became available
 * after that clock cannot be admitted — its observation history ends in the
 * future and downstream validation rejects the whole profile as
 * `future-history` — so the consumer must read the newest cohort the clock
 * already covered instead of dropping the evidence entirely.
 *
 * A bounded read therefore also admits a `superseded` generation: the newest
 * cohort inside the clock is normally the one the newest publication
 * displaced. Callers with no pinned clock keep using
 * {@link latestPublishedGeneration}, which reads the live `published` pointer.
 */
export async function latestPublishedGenerationAtOrBefore(
  db: D1Database,
  surface: string,
  publishedAtCeilingSec: number,
  signal?: AbortSignal,
): Promise<SurfaceGenerationRow | null> {
  return runWithOverloadRetry(
    () =>
      db
        .prepare(
          `${SURFACE_GENERATION_COLUMNS}
       WHERE surface = ? AND state IN ('published', 'superseded')
         AND published_at IS NOT NULL AND published_at <= ?
       ORDER BY published_at DESC, started_at DESC
       LIMIT 1`,
        )
        .bind(surface, publishedAtCeilingSec)
        .first<SurfaceGenerationRow>(),
    3,
    signal,
  );
}

/**
 * Superseded quote generations inside the lookback whose row count still matches the published ledger, newest first.
 *
 * `publishedAtCeiling` mirrors {@link latestPublishedGenerationAtOrBefore}: a
 * clock-pinned consumer must not fold a cohort it cannot admit into its
 * observation history either, because that window end is exactly what the
 * `future-history` guard compares against the same clock.
 */
export interface SupersededQuoteGeneration {
  generationId: string;
  publishedAt: number;
  targetGenerationId: string | null;
  storageFormat: MeasuredExecutionStorageFormat;
}

export async function loadSupersededQuoteGenerations(input: {
  db: D1Database;
  quoteSurface: string;
  publishedAtFloor: number;
  publishedAtCeiling?: number;
  signal?: AbortSignal;
}): Promise<SupersededQuoteGeneration[]> {
  const ceilingFilter = input.publishedAtCeiling === undefined
    ? ""
    : "\n         AND history_generation.published_at <= ?";
  const result = await runWithOverloadRetry(
    () =>
      input.db
        .prepare(
          `SELECT history_generation.generation_id,
              history_generation.published_at,
              history_generation.dependency_snapshot_json,
              history_generation.validation_summary_json
       FROM surface_publication_generations history_generation
       WHERE history_generation.surface = ? AND history_generation.state = 'superseded'
         AND history_generation.published_at IS NOT NULL AND history_generation.published_at >= ?${ceilingFilter}
         AND history_generation.expected_rows IS NOT NULL
         AND history_generation.published_rows = history_generation.expected_rows
         AND history_generation.expected_rows = CASE
           WHEN history_generation.validation_summary_json IS NOT NULL
             AND json_valid(history_generation.validation_summary_json)
             AND json_extract(history_generation.validation_summary_json, '$.storageFormat') = 'cohort-json'
           THEN (
             SELECT COALESCE(SUM(complete_cohorts.record_count), 0)
             FROM dex_measured_execution_quote_cohorts complete_cohorts
             WHERE complete_cohorts.generation_id = history_generation.generation_id
           )
           WHEN history_generation.validation_summary_json IS NULL
             OR (json_valid(history_generation.validation_summary_json)
               AND COALESCE(json_extract(history_generation.validation_summary_json, '$.storageFormat'), 'row') = 'row')
           THEN (
             SELECT COUNT(*)
             FROM dex_measured_execution_quotes complete_quotes
             WHERE complete_quotes.generation_id = history_generation.generation_id
           )
           ELSE -1
         END
       ORDER BY history_generation.published_at DESC, history_generation.generation_id DESC`,
        )
        .bind(
          ...(input.publishedAtCeiling === undefined
            ? [input.quoteSurface, input.publishedAtFloor]
            : [input.quoteSurface, input.publishedAtFloor, input.publishedAtCeiling]),
        )
        .all<{
          generation_id: string;
          published_at: number;
          dependency_snapshot_json: string | null;
          validation_summary_json: string | null;
        }>(),
    3,
    input.signal,
  );
  const generations: SupersededQuoteGeneration[] = [];
  for (const row of result.results ?? []) {
    let storageFormat: MeasuredExecutionStorageFormat;
    try {
      storageFormat = resolveMeasuredExecutionStorageFormat(row, `superseded quote generation ${row.generation_id}`);
    } catch {
      continue;
    }
    let targetGenerationId: string | null = null;
    if (row.dependency_snapshot_json != null) {
      const parsed = parseJson(row.dependency_snapshot_json, { onFailure: () => undefined });
      if (parsed.ok && parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)) {
        const candidate = (parsed.value as Record<string, unknown>).targetGenerationId;
        if (typeof candidate === "string" && candidate.length > 0) {
          targetGenerationId = candidate;
        }
      }
    }
    generations.push({
      generationId: row.generation_id,
      publishedAt: row.published_at,
      targetGenerationId,
      storageFormat,
    });
  }
  return generations;
}

export async function markGenerationFailed(db: D1Database, surface: string, id: string, reason: string): Promise<void> {
  try {
    await db
      .prepare(
        `UPDATE surface_publication_generations
       SET state = 'failed', failure_reason = ?
       WHERE surface = ? AND generation_id = ? AND state IN ('candidate', 'validated')`,
      )
      .bind(reason.slice(0, 500), surface, id)
      .run();
  } catch {
    // The original publication error remains authoritative.
  }
}

export async function publishGenerationPointer(input: {
  db: D1Database;
  surface: string;
  generationId: string;
  previousGenerationId: string | null;
  nowSec: number;
  rowCount: number;
  validationSummary: unknown;
  signal?: AbortSignal;
}): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  const previousGuard =
    input.previousGenerationId == null
      ? ""
      : ` AND EXISTS (
          SELECT 1 FROM surface_publication_generations
          WHERE surface = ? AND generation_id = ? AND state = 'published'
        )`;
  statements.push(
    input.db
      .prepare(
        `UPDATE surface_publication_generations
     SET state = 'published', validated_at = ?, published_at = ?, published_rows = ?, validation_summary_json = ?
     WHERE surface = ? AND generation_id = ? AND state = 'candidate'${previousGuard}`,
      )
      .bind(
        input.nowSec,
        input.nowSec,
        input.rowCount,
        JSON.stringify(input.validationSummary),
        input.surface,
        input.generationId,
        ...(input.previousGenerationId == null ? [] : [input.surface, input.previousGenerationId]),
      ),
  );
  if (input.previousGenerationId != null) {
    statements.push(
      input.db
        .prepare(
          `UPDATE surface_publication_generations
       SET state = 'superseded'
       WHERE surface = ? AND generation_id = ? AND state = 'published'
         AND EXISTS (
           SELECT 1 FROM surface_publication_generations
           WHERE surface = ? AND generation_id = ? AND state = 'published'
         )`,
        )
        .bind(input.surface, input.previousGenerationId, input.surface, input.generationId),
    );
  }
  const changes = await executeAtomicBatch(input.db, statements, { signal: input.signal });
  const expectedChanges = input.previousGenerationId == null ? 1 : 2;
  if (changes !== expectedChanges) {
    throw new Error(`Publication pointer update failed for ${input.surface}/${input.generationId}`);
  }
}
