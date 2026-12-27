import { buildInClause } from "../d1-primitives";
import { toErrorMessage } from "@shared/lib/error-utils";
import { D1_TABLE_GROWTH_SNAPSHOT_CACHE_KEY } from "@shared/lib/operational-cache-keys";
import { assessD1Capacity, assessD1QuotaUsage } from "@shared/lib/d1-capacity";
import type { D1CapacityAssessment, D1UsageSummary } from "@shared/types/status";
import type { CloudflareD1StatusConfig } from "../env";
import { fetchTextWithRetry } from "../fetch-retry";
import { isRecord } from "@shared/lib/type-guards";
import { logWorkerEvent } from "../structured-log";
import { getCache, setCacheIfNewer } from "../db-cache";
import { rethrowIfAborted, sleepWithSignal, throwIfAborted } from "../abort";
import { D1_HEAVY_STATEMENT_IDLE_RATIO, D1_RESOURCE_WINDOW_MS, isD1ResourceWindowError } from "../d1-overload-retry";
import { parseJsonObjectWithSchema } from "../json-parse";
import { z } from "zod";
import {
  D1_CAPACITY_OBSERVATION_INTERVAL_SEC,
  loadCachedD1CapacityAssessment,
  refreshD1CapacityAssessment,
} from "./d1-capacity-store";

const D1_TABLE_GROWTH_SNAPSHOT_INTERVAL_SEC = 24 * 60 * 60;
const D1_TABLE_GROWTH_CACHE_MAX_AGE_SEC = 50 * 60 * 60;
const D1_TABLE_GROWTH_SNAPSHOT_VERSION = 1;
const D1_TABLE_GROWTH_TOP_N = 10;

export type D1TableGrowthRow = z.output<typeof D1TableGrowthRowSchema>;
export type D1TableGrowthSnapshot = z.output<typeof D1TableGrowthSnapshotSchema>;

export type D1UsageSummaryWithTableGrowth = D1UsageSummary & {
  tableGrowth: D1TableGrowthSnapshot | null;
};

interface D1TableGrowthRule {
  name?: string;
  prefix?: string;
}

// Keep this allowlist bounded to append-only or high-write families. The
// sqlite_master query below discovers only tables in these named families;
// table-specific timestamp columns are listed separately because the family
// prefixes contain tables with different schemas.
const D1_TABLE_GROWTH_RULES: D1TableGrowthRule[] = [
  // Daily supply snapshots are the primary expected archive-growth family.
  { name: "supply_history" },
  { prefix: "chain_supply_history" },
  // Scheduler and depeg event history are high-write operational families.
  { prefix: "cron_" },
  { prefix: "depeg_" },
  // Yield and DEX history/staging include the main market-data append paths.
  { prefix: "yield_" },
  { prefix: "dex_" },
  // Telegram activity and the remaining append-only analytical histories.
  { prefix: "telegram_" },
  { name: "mint_burn_events" },
  { name: "mint_burn_hourly" },
  { name: "reserve_composition_history" },
  { name: "reserve_sync_attempt_history" },
  { name: "stability_index_samples" },
  { name: "stress_signal_history" },
  { name: "stress_signals" },
  { name: "tape_events" },
  { name: "blacklist_events" },
  // Queue evaluation, scheduled-child and producer receipts, one or more rows per run.
  { prefix: "v9_eval_" },
  { prefix: "reserve_continuation_" },
  { name: "scheduled_child_attempts" },
  { name: "worker_producer_history" },
  // Safety Score captures, journals, attempts and published fragments.
  { prefix: "safety_score_" },
  // Insert-only tables without a prune.
  { name: "block_timestamp_cache" },
  { name: "mint_burn_supply_reconciliation" },
  { name: "public_snapshot_archive" },
  { name: "safety_grade_history" },
  { name: "status_transitions" },
];

// #2569: retired in favor of the cohort tables; skip until the operated
// post-squash drop removes these two tables.
const D1_TABLE_GROWTH_EXCLUDED_TABLES = new Set([
  "dex_measured_execution_quotes",
  "dex_measured_execution_targets",
]);

// Every other table: state keyed by asset, job or client, pruned windows, low-volume audit rows and
// tables no writer fills. The schema test fails until a new table has a growth rule or an entry here.
export const D1_TABLES_WITHOUT_GROWTH_TRACKING: ReadonlySet<string> = new Set([
  ...D1_TABLE_GROWTH_EXCLUDED_TABLES,
  "admin_action_audit", "admin_idempotency_keys", "api_key_audit_log", "api_key_donor_claims", "api_key_donor_credits",
  "api_key_donor_transfer_credits", "api_key_email_grants", "api_key_monthly_usage", "api_key_rate_limit",
  "api_key_request_stats", "api_key_self_serve_revocations", "api_keys", "api_request_consumer_stats",
  "api_request_source_samples", "authoritative_vault_rates", "blacklist_amount_repair_queue",
  "blacklist_current_balances", "blacklist_reconciliation_runs", "blacklist_sync_state",
  "cache", "d1_capacity_observations", "daily_digest", "dependency_scenario_payload_chunks",
  "detail_cache_write_generations", "feedback_rate_limit", "kv_config", "mint_burn_admission",
  "mint_burn_config_deferral", "mint_burn_dirty_hours", "mint_burn_publication_policy", "mint_burn_run_state",
  "mint_burn_scan_coverage", "mint_burn_supply_proof_configs", "mint_burn_supply_proofs",
  "mint_burn_sync_state", "mint_burn_writer_epoch_coverage",
  "mint_burn_writer_epoch_hours", "onchain_supply", "price_cache", "pricing_provider_runtime_state", "public_snapshots", "redemption_backstop",
  "redemption_backstop_history", "redemption_backstop_run_rows", "redemption_backstop_runs",
  "report_card_evidence_journal", "reserve_composition", "reserve_sync_state",
  "selector_snapshot_daily_quota", "site_data_request_samples", "site_data_request_stats",
  "social_scorecard_daily_quota", "stability_index", "status_discrepancy_state", "status_probe_runs", "status_state",
  "stress_signal_history_generations", "stress_signal_publication_rows", "stress_signals_latest", "surface_publication_generations",
  "worker_canary_runs", "worker_producer_heads", "worker_producer_retained_counts", "worker_repair_tasks",
  "worker_scheduled_checkpoints",
]);

// Only query timestamp columns verified in the migration schema. Tables in a
// matched family without an entry here still receive row-count telemetry.
// Mark only leading columns of non-partial indexes in the deployed schema.
const D1_TABLE_GROWTH_TIMESTAMP_COLUMNS: Record<string, string | { indexed: string }> = {
  blacklist_events: { indexed: "timestamp" },
  chain_supply_history: "snapshot_date",
  cron_runs: { indexed: "started_at" },
  cron_run_progress: "started_at",
  cron_slot_executions: { indexed: "started_at" },
  depeg_backfill_runs: "started_at",
  depeg_event_provenance: "created_at",
  depeg_events: { indexed: "started_at" },
  depeg_pending: "first_seen_at",
  depeg_pending_outcomes: "outcome_at",
  depeg_resolver_assessments: "created_at",
  depeg_resolver_publication_snapshot_refs: "published_at",
  depeg_resolver_publication_snapshots: "published_at",
  depeg_resolver_publication_snapshots_v2: "published_at",
  dex_deployment_outcomes: "observed_at",
  dex_discovery_meta: "last_crawl_at",
  dex_liquidity: "updated_at",
  dex_liquidity_history: { indexed: "snapshot_date" },
  dex_measured_execution_quote_cohorts: "created_at",
  dex_measured_execution_target_cohorts: "created_at",
  dex_price_challenger_snapshots: "snapshot_at",
  dex_price_challengers: "snapshot_at",
  dex_prices: { indexed: "updated_at" },
  mint_burn_events: { indexed: "timestamp" },
  mint_burn_hourly: { indexed: "hour_ts" },
  reserve_composition_history: { indexed: "fetched_at" },
  reserve_continuation_child_attempts: "started_at",
  reserve_continuation_executions: "started_at",
  reserve_sync_attempt_history: { indexed: "attempted_at" },
  safety_score_capture_archive: "archived_at",
  safety_score_history_v2: "created_at",
  safety_score_publication_attempts: { indexed: "attempted_at" },
  safety_score_publication_journal: { indexed: "published_at" },
  safety_score_v9_supply_attribution_journal: { indexed: "recorded_at" },
  scheduled_child_attempts: "started_at",
  stability_index_samples: "stored_at",
  stress_signal_history: { indexed: "snapshot_date" },
  stress_signals: { indexed: "computed_at" },
  supply_history: { indexed: "snapshot_date" },
  tape_events: { indexed: "ts" },
  telegram_deliveries: "created_at",
  telegram_processed_updates: { indexed: "received_at" },
  telegram_subscribers: "created_at",
  telegram_usage_daily: "last_seen_at",
  telegram_watcher_lifecycle_daily: { indexed: "snapshot_at" },
  v9_eval_chunks: { indexed: "created_at" },
  v9_eval_queue_executions: "started_at",
  v9_eval_runs: "created_at",
  worker_producer_history: "created_at",
  yield_data: "updated_at",
  yield_history: { indexed: "recorded_at" },
  yield_publication_generations: "created_at",
  yield_source_decision_alternatives: { indexed: "recorded_at" },
  yield_source_decisions: { indexed: "created_at" },
};

interface D1TableGrowthMeasurement {
  row_count: number | string | null;
  oldest_timestamp?: number | string | null;
  newest_timestamp?: number | string | null;
}

interface D1TableNameRow {
  name?: string | null;
}

type D1TableGrowthCacheEnvelope = z.output<typeof D1TableGrowthCacheEnvelopeSchema>;

const FiniteNumberSchema = z.number().finite();
const D1TableGrowthRowSchema = z.object({
  tableName: z.string(),
  rowCount: FiniteNumberSchema,
  previousRowCount: FiniteNumberSchema.nullable(),
  rowCountDelta: FiniteNumberSchema.nullable(),
  oldestTimestamp: FiniteNumberSchema.nullable(),
  newestTimestamp: FiniteNumberSchema.nullable(),
});
const D1TableGrowthTopGrowerSchema = z.object({
  tableName: z.string(),
  rowCount: FiniteNumberSchema,
  rowCountDelta: FiniteNumberSchema,
});
export const D1TableGrowthSnapshotSchema = z.object({
  checkedAt: FiniteNumberSchema,
  utcDay: FiniteNumberSchema,
  previousCheckedAt: FiniteNumberSchema.nullable(),
  tables: z.array(D1TableGrowthRowSchema),
  topGrowers: z.array(D1TableGrowthTopGrowerSchema),
  failedTables: z.array(z.string()).default([]),
});
const D1TableGrowthCacheEnvelopeSchema = z.object({
  version: z.literal(D1_TABLE_GROWTH_SNAPSHOT_VERSION),
  snapshot: D1TableGrowthSnapshotSchema,
});

interface D1DatabaseInfoResult {
  uuid?: string;
  name?: string;
  file_size?: number | string | null;
  num_tables?: number | string | null;
  region?: string | null;
  read_replication?: {
    mode?: string | null;
  } | null;
}

class D1UsagePayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "D1UsagePayloadError";
  }
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function getErrorMessage(errors: unknown): string | null {
  if (!Array.isArray(errors)) return null;
  for (const error of errors) {
    if (!isRecord(error)) continue;
    const message = error.message;
    if (typeof message === "string" && message.trim().length > 0) {
      return message.trim();
    }
  }
  return null;
}

function parseOptionalString(value: unknown, fieldName: string): string | null {
  if (value == null) return null;
  if (typeof value === "string") return value;
  throw new D1UsagePayloadError(`${fieldName} must be a string when present`);
}

function parseOptionalNumber(value: unknown, fieldName: string): number | null {
  if (value == null) return null;
  const parsed = toNumber(value);
  if (parsed != null) return parsed;
  throw new D1UsagePayloadError(`${fieldName} must be a finite number when present`);
}

function parseDatabaseInfoEnvelope(payload: unknown): D1DatabaseInfoResult {
  if (!isRecord(payload)) {
    throw new D1UsagePayloadError("Cloudflare D1 database info response was not an object");
  }

  if (payload.success === false) {
    throw new D1UsagePayloadError(getErrorMessage(payload.errors) ?? "Cloudflare D1 database info fetch failed");
  }

  if (payload.success !== true) {
    throw new D1UsagePayloadError("Cloudflare D1 database info response was missing success=true");
  }

  if (!isRecord(payload.result)) {
    throw new D1UsagePayloadError("Cloudflare D1 database info response was missing result");
  }

  const readReplication = payload.result.read_replication;
  if (readReplication != null && !isRecord(readReplication)) {
    throw new D1UsagePayloadError("Cloudflare D1 database info read_replication must be an object when present");
  }

  return {
    uuid: parseOptionalString(payload.result.uuid, "Cloudflare D1 database info result.uuid") ?? undefined,
    name: parseOptionalString(payload.result.name, "Cloudflare D1 database info result.name") ?? undefined,
    file_size: parseOptionalNumber(payload.result.file_size, "Cloudflare D1 database info result.file_size"),
    num_tables: parseOptionalNumber(payload.result.num_tables, "Cloudflare D1 database info result.num_tables"),
    region: parseOptionalString(payload.result.region, "Cloudflare D1 database info result.region"),
    read_replication: readReplication
      ? {
          mode: parseOptionalString(readReplication.mode, "Cloudflare D1 database info result.read_replication.mode"),
        }
      : null,
  };
}

function sumAnalyticsMetric(values: readonly (number | null)[]): number | null {
  // No groups is an observed zero-volume window; a present group with a null
  // metric is unavailable evidence and must not become a zero-volume claim.
  if (values.length === 0) return 0;
  if (values.some((value) => value == null)) return null;
  return values.reduce<number>((sum, value) => sum + (value as number), 0);
}

function parseAnalyticsEnvelope(
  payload: unknown,
): Pick<D1UsageSummary, "readQueries24h" | "writeQueries24h" | "rowsRead24h" | "rowsWritten24h"> {
  if (!isRecord(payload)) {
    throw new D1UsagePayloadError("Cloudflare D1 analytics response was not an object");
  }

  if (payload.errors != null && !Array.isArray(payload.errors)) {
    throw new D1UsagePayloadError("Cloudflare D1 analytics errors field must be an array when present");
  }

  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    throw new D1UsagePayloadError(getErrorMessage(payload.errors) ?? "Cloudflare D1 analytics fetch failed");
  }

  if (!isRecord(payload.data)) {
    throw new D1UsagePayloadError("Cloudflare D1 analytics response was missing data");
  }
  if (!isRecord(payload.data.viewer)) {
    throw new D1UsagePayloadError("Cloudflare D1 analytics response was missing viewer");
  }
  if (!Array.isArray(payload.data.viewer.accounts)) {
    throw new D1UsagePayloadError("Cloudflare D1 analytics response was missing accounts");
  }

  const account: unknown = payload.data.viewer.accounts[0];
  if (!isRecord(account)) {
    throw new D1UsagePayloadError("Cloudflare D1 analytics response was missing account");
  }
  if (!Array.isArray(account.d1AnalyticsAdaptiveGroups)) {
    throw new D1UsagePayloadError("Cloudflare D1 analytics response was missing d1AnalyticsAdaptiveGroups");
  }

  const readQueries: Array<number | null> = [];
  const writeQueries: Array<number | null> = [];
  const rowsRead: Array<number | null> = [];
  const rowsWritten: Array<number | null> = [];

  for (const group of account.d1AnalyticsAdaptiveGroups) {
    if (!isRecord(group)) {
      throw new D1UsagePayloadError("Cloudflare D1 analytics group must be an object");
    }
    if (!isRecord(group.sum)) {
      throw new D1UsagePayloadError("Cloudflare D1 analytics group was missing sum");
    }
    readQueries.push(parseOptionalNumber(group.sum.readQueries, "Cloudflare D1 analytics sum.readQueries"));
    writeQueries.push(parseOptionalNumber(group.sum.writeQueries, "Cloudflare D1 analytics sum.writeQueries"));
    rowsRead.push(parseOptionalNumber(group.sum.rowsRead, "Cloudflare D1 analytics sum.rowsRead"));
    rowsWritten.push(parseOptionalNumber(group.sum.rowsWritten, "Cloudflare D1 analytics sum.rowsWritten"));
  }

  return {
    readQueries24h: sumAnalyticsMetric(readQueries),
    writeQueries24h: sumAnalyticsMetric(writeQueries),
    rowsRead24h: sumAnalyticsMetric(rowsRead),
    rowsWritten24h: sumAnalyticsMetric(rowsWritten),
  };
}

function parseD1TableGrowthSnapshot(value: string): D1TableGrowthSnapshot | null {
  return parseJsonObjectWithSchema(value, D1TableGrowthCacheEnvelopeSchema)?.snapshot ?? null;
}

function buildD1TableGrowthDiscoveryQuery(): { sql: string; binds: unknown[] } {
  const exactNames = D1_TABLE_GROWTH_RULES.flatMap((rule) => rule.name ? [rule.name] : []);
  const prefixes = D1_TABLE_GROWTH_RULES.flatMap((rule) => rule.prefix ? [rule.prefix] : []);
  const predicates: string[] = [];
  const binds: unknown[] = [];
  if (exactNames.length > 0) {
    predicates.push(`name IN (${buildInClause(exactNames).sql})`);
    binds.push(...exactNames);
  }
  for (const prefix of prefixes) {
    predicates.push("substr(name, 1, ?) = ?");
    binds.push(prefix.length, prefix);
  }
  const excludedNames = [...D1_TABLE_GROWTH_EXCLUDED_TABLES];
  binds.push(...excludedNames);
  return {
    sql: `SELECT name
            FROM sqlite_master
           WHERE type = 'table'
             AND (${predicates.join(" OR ")})
             AND name NOT IN (${buildInClause(excludedNames).sql})
           ORDER BY name`,
    binds,
  };
}

function quoteD1Identifier(value: string): string | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) return null;
  return `"${value}"`;
}

async function readD1TableGrowthMeasurement(
  db: D1Database,
  tableName: string,
): Promise<D1TableGrowthMeasurement | null> {
  const quotedTableName = quoteD1Identifier(tableName);
  if (!quotedTableName) return null;
  const timestampColumn = D1_TABLE_GROWTH_TIMESTAMP_COLUMNS[tableName];
  const indexed = typeof timestampColumn === "object";
  const column = timestampColumn && quoteD1Identifier(indexed ? timestampColumn.indexed : timestampColumn);
  // SQLite can seek each indexed extreme and fast-count independently. Keep
  // the combined scan for unindexed clocks to avoid scanning them twice.
  const aggregate = (fn: "COUNT" | "MIN" | "MAX", field = column) => indexed
    ? `(SELECT ${fn}(${field}) FROM ${quotedTableName})`
    : `${fn}(${field})`;
  const timestampProjection = column
    ? `, ${aggregate("MIN")} AS oldest_timestamp, ${aggregate("MAX")} AS newest_timestamp`
    : "";
  return db
    // SAFETY: quotedTableName comes from the sqlite_master allowlist discovery and
    // quoteD1Identifier's strict [A-Za-z_][A-Za-z0-9_]* validation; the timestamp
    // column is a literal from D1_TABLE_GROWTH_TIMESTAMP_COLUMNS, same validation.
    .prepare(`SELECT ${aggregate("COUNT", "*")} AS row_count${timestampProjection}${indexed ? "" : ` FROM ${quotedTableName}`}`)
    .first<D1TableGrowthMeasurement>();
}


async function loadCachedD1TableGrowthSnapshot(
  db: D1Database,
  observedAt?: number,
): Promise<D1TableGrowthSnapshot | null> {
  const cached = await getCache(db, D1_TABLE_GROWTH_SNAPSHOT_CACHE_KEY);
  const snapshot = cached ? parseD1TableGrowthSnapshot(cached.value) : null;
  if (snapshot == null || observedAt == null) return snapshot;
  return observedAt >= snapshot.checkedAt
    && observedAt - snapshot.checkedAt <= D1_TABLE_GROWTH_CACHE_MAX_AGE_SEC
    ? snapshot
    : null;
}

export async function refreshD1TableGrowthSnapshot(
  db: D1Database,
  observedAt: number,
  options: { signal?: AbortSignal } = {},
): Promise<D1TableGrowthSnapshot | null> {
  const { signal } = options;
  const utcDay = Math.floor(observedAt / D1_TABLE_GROWTH_SNAPSHOT_INTERVAL_SEC)
    * D1_TABLE_GROWTH_SNAPSHOT_INTERVAL_SEC;
  const previous = await loadCachedD1TableGrowthSnapshot(db);
  if (previous?.utcDay === utcDay) return previous;
  const baselineIsComparable = previous != null
    && observedAt >= previous.checkedAt
    && observedAt - previous.checkedAt <= D1_TABLE_GROWTH_SNAPSHOT_INTERVAL_SEC * 1.5;
  const discovery = buildD1TableGrowthDiscoveryQuery();
  const discovered = await db
    .prepare(discovery.sql)
    .bind(...discovery.binds)
    .all<D1TableNameRow>();
  const previousByTable = new Map((previous?.tables ?? []).map((row) => [row.tableName, row]));
  const tables: D1TableGrowthRow[] = [];
  const failedTables: string[] = [];

  // Keep these reads serial: the Worker cron lanes share a small D1 connection pool.
  // Full-table COUNT(*) reads are heavy, so idle in proportion to each one (the
  // shared D1 convention) and stop between tables once the run is cancelled.
  for (const discoveredRow of discovered.results ?? []) {
    const tableName = discoveredRow.name;
    if (typeof tableName !== "string" || D1_TABLE_GROWTH_EXCLUDED_TABLES.has(tableName)) continue;
    throwIfAborted(signal);
    const startedAtMs = Date.now();
    try {
      const measurement = await readD1TableGrowthMeasurement(db, tableName);
      const rowCount = measurement?.row_count;
      if (typeof rowCount !== "number" || !Number.isSafeInteger(rowCount) || rowCount < 0) {
        failedTables.push(tableName);
        continue;
      }
      const previousRow = previousByTable.get(tableName);
      tables.push({
        tableName,
        rowCount,
        previousRowCount: previousRow?.rowCount ?? null,
        rowCountDelta: previousRow && baselineIsComparable ? rowCount - previousRow.rowCount : null,
        oldestTimestamp: toNumber(measurement?.oldest_timestamp),
        newestTimestamp: toNumber(measurement?.newest_timestamp),
      });
    } catch (error) {
      rethrowIfAborted(error, signal);
      failedTables.push(tableName);
      if (isD1ResourceWindowError(error)) {
        await sleepWithSignal(D1_RESOURCE_WINDOW_MS, signal);
        continue;
      }
    }
    await sleepWithSignal((Date.now() - startedAtMs) * D1_HEAVY_STATEMENT_IDLE_RATIO, signal);
  }

  const topGrowers = tables
    .filter((row): row is D1TableGrowthRow & { rowCountDelta: number } => row.rowCountDelta != null && row.rowCountDelta > 0)
    .sort((left, right) => right.rowCountDelta - left.rowCountDelta || left.tableName.localeCompare(right.tableName))
    .slice(0, D1_TABLE_GROWTH_TOP_N)
    .map((row) => ({
      tableName: row.tableName,
      rowCount: row.rowCount,
      rowCountDelta: row.rowCountDelta,
    }));
  const snapshot: D1TableGrowthSnapshot = {
    checkedAt: observedAt,
    utcDay,
    previousCheckedAt: previous?.checkedAt ?? null,
    tables,
    topGrowers,
    failedTables,
  };
  const envelope: D1TableGrowthCacheEnvelope = {
    version: D1_TABLE_GROWTH_SNAPSHOT_VERSION,
    snapshot,
  };
  // A zero-length idle skips the pacing check, so a cancelled final read must not publish the day.
  await setCacheIfNewer(
    db,
    D1_TABLE_GROWTH_SNAPSHOT_CACHE_KEY,
    JSON.stringify(envelope),
    observedAt,
    signal,
  );
  return snapshot;
}

async function fetchJson(url: string, init: RequestInit, errorPrefix: string): Promise<unknown> {
  const result = await fetchTextWithRetry(url, init, 0, {
    timeoutMs: 5_000,
    maxResponseBytes: 2 * 1024 * 1024,
    returnFinalResponse: true,
  });
  if (!result) throw new Error(errorPrefix);
  if (!result.response.ok) throw new Error(`${errorPrefix} (${result.response.status})`);
  try {
    return JSON.parse(result.body) as unknown;
  } catch {
    throw new Error(`${errorPrefix}: invalid JSON response`);
  }
}

async function fetchDatabaseInfo(config: CloudflareD1StatusConfig): Promise<D1DatabaseInfoResult> {
  const payload = await fetchJson(
    `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/d1/database/${config.databaseId}`,
    {
      headers: {
        "Authorization": `Bearer ${config.apiToken}`,
        "Content-Type": "application/json",
      },
    },
    "Cloudflare D1 database info fetch failed",
  );
  return parseDatabaseInfoEnvelope(payload);
}

async function recentCapacityAssessment(db: D1Database, nowSeconds: number) {
  const cached = await loadCachedD1CapacityAssessment(db, nowSeconds, D1_CAPACITY_OBSERVATION_INTERVAL_SEC);
  return cached.assessment;
}

async function assessDatabaseCapacity(
  databaseInfo: D1DatabaseInfoResult,
  nowSeconds: number,
  db?: D1Database,
): Promise<D1CapacityAssessment | null> {
  const databaseSizeBytes = toNumber(databaseInfo.file_size);
  if (databaseSizeBytes == null) return null;

  if (!db) {
    return assessD1Capacity({ observedAt: nowSeconds, databaseSizeBytes });
  }

  try {
    const cached = await recentCapacityAssessment(db, nowSeconds);
    if (cached) return cached;
    return await refreshD1CapacityAssessment(db, databaseSizeBytes, nowSeconds);
  } catch (error) {
    logWorkerEvent({
      scope: "status",
      level: "warn",
      event: "d1_capacity_observation_failed",
      route: "status",
      source: "cloudflare-d1-status",
      message: "D1 capacity observation persistence failed; returning a point-in-time assessment",
      error,
    });
    return assessD1Capacity({ observedAt: nowSeconds, databaseSizeBytes });
  }
}

async function fetchAnalytics(
  config: CloudflareD1StatusConfig,
  windowStartIso: string,
  windowEndIso: string,
): Promise<Pick<D1UsageSummary, "readQueries24h" | "writeQueries24h" | "rowsRead24h" | "rowsWritten24h">> {
  const payload = await fetchJson(
    "https://api.cloudflare.com/client/v4/graphql",
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${config.apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: `query getD1MetricsOverviewQuery($accountTag: string, $filter: d1AnalyticsAdaptiveGroupsFilter_InputObject) {
          viewer {
            accounts(filter: {accountTag: $accountTag}) {
              d1AnalyticsAdaptiveGroups(limit: 10000, filter: $filter) {
                sum {
                  readQueries
                  writeQueries
                  rowsRead
                  rowsWritten
                }
              }
            }
          }
        }`,
        operationName: "getD1MetricsOverviewQuery",
        variables: {
          accountTag: config.accountId,
          filter: {
            AND: [
              {
                datetimeHour_geq: windowStartIso,
                datetimeHour_leq: windowEndIso,
                databaseId: config.databaseId,
              },
            ],
          },
        },
      }),
    },
    "Cloudflare D1 analytics fetch failed",
  );
  return parseAnalyticsEnvelope(payload);
}


export async function getD1UsageSummary(
  config: CloudflareD1StatusConfig,
  nowSeconds: number,
  db?: D1Database,
): Promise<D1UsageSummaryWithTableGrowth> {
  const checkedAt = nowSeconds;
  const windowEnd = nowSeconds;
  const windowStart = Math.max(0, nowSeconds - 86_400);
  const windowStartIso = new Date(windowStart * 1000).toISOString();
  const windowEndIso = new Date(windowEnd * 1000).toISOString();

  const [databaseInfo, analytics] = await Promise.all([
    fetchDatabaseInfo(config),
    fetchAnalytics(config, windowStartIso, windowEndIso),
  ]);
  const capacity = await assessDatabaseCapacity(databaseInfo, nowSeconds, db);
  let tableGrowth: D1TableGrowthSnapshot | null = null;
  if (db) {
    try {
      tableGrowth = await loadCachedD1TableGrowthSnapshot(db, nowSeconds);
    } catch (error) {
      logWorkerEvent({
        scope: "status",
        level: "warn",
        event: "d1_table_growth_snapshot_read_failed",
        route: "status",
        source: "d1-table-growth",
        message: "D1 table growth snapshot read failed; returning usage telemetry without the additive snapshot",
        error,
      });
    }
  }

  return {
    checkedAt,
    windowStart,
    windowEnd,
    databaseId: databaseInfo.uuid ?? config.databaseId,
    databaseName: typeof databaseInfo.name === "string" ? databaseInfo.name : null,
    databaseSizeBytes: toNumber(databaseInfo.file_size),
    numTables: toNumber(databaseInfo.num_tables),
    region: typeof databaseInfo.region === "string" ? databaseInfo.region : null,
    readReplicationMode: typeof databaseInfo.read_replication?.mode === "string"
      ? databaseInfo.read_replication.mode
      : null,
    capacity,
    quota: assessD1QuotaUsage({
      rowsRead24h: analytics.rowsRead24h,
      rowsWritten24h: analytics.rowsWritten24h,
    }),
    tableGrowth,
    ...analytics,
  };
}

export interface D1CapacityMonitoringResult {
  assessment: D1CapacityAssessment | null;
  error: string | null;
}

export async function refreshD1CapacityMonitoring(
  db: D1Database,
  config: CloudflareD1StatusConfig,
  nowSeconds: number,
): Promise<D1CapacityMonitoringResult> {
  try {
    const cached = await recentCapacityAssessment(db, nowSeconds).catch(() => null);
    if (cached) return { assessment: cached, error: null };
    const info = await fetchDatabaseInfo(config);
    const assessment = await assessDatabaseCapacity(info, nowSeconds, db);
    if (!assessment) throw new Error("Cloudflare D1 database info omitted file_size");
    return { assessment, error: null };
  } catch (error) {
    const message = toErrorMessage(error);
    logWorkerEvent({
      scope: "status",
      level: "warn",
      event: "d1_capacity_monitor_failed",
      job: "status-self-check",
      source: "cloudflare-d1-status",
      message: "D1 capacity monitor failed",
      error,
    });
    return { assessment: null, error: message };
  }
}
