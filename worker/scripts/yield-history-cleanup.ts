#!/usr/bin/env npx tsx

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { runCliEntrypoint, writeCliHelpIfRequested } from "../../scripts/lib/cli-args.mjs";
import { parseYieldHistoryWriterPause, YIELD_HISTORY_CLEANUP_WRITER_PAUSE_KEY } from "../src/lib/yield-history-cleanup";
import {
  LEGACY_BEST_YIELD_SOURCE_KEY,
  YIELD_HISTORY_OWNERSHIP_HANDOFFS,
} from "../src/lib/yield-history-ownership-handoffs";
import {
  parseDestructiveOperationArgs,
  type DestructiveOperationMode,
} from "./lib/destructive-operation-guard";
import { createWorkerD1Client, sqlValue } from "./lib/remote-d1";

const DB_NAME = "stablecoin-db";
const SCRIPT_NAME = "yield-history-cleanup";
const SCRIPT_USAGE = `Usage: tsx worker/scripts/yield-history-cleanup.ts [options]

Default Wrangler mode is a remote D1 dry-run. Every Wrangler D1 mutation, including
writer-pause changes, requires --execute --confirm ${SCRIPT_NAME}. SQLite restore remains
an explicit local-file operation.

Options:
  --sqlite <path>              Use a local SQLite database file
  --export <path>              Write a rollback artifact before cleanup (required for remote --execute)
  --restore <path>             Restore rows from a cleanup artifact
  --operator <name>            Record the operator in exported pause/artifact metadata
  --arm-writer-pause           Preview or arm the Wrangler D1 yield writer pause
  --clear-writer-pause         Preview or clear the Wrangler D1 yield writer pause
  --execute                    Execute the selected mutation
  --confirm <script>           Required for live mutation; value must be ${SCRIPT_NAME}
  --dry-run                    Force dry-run mode
  --local                      Target local Wrangler D1
  --remote                     Target remote Wrangler D1 (default)
  -h, --help                   Show this help`;

const YIELD_HISTORY_COLUMNS = [
  "stablecoin_id",
  "source_key",
  "recorded_at",
  "source_observed_at",
  "is_best",
  "apy",
  "apy_base",
  "apy_reward",
  "exchange_rate",
  "source_tvl_usd",
  "data_source",
  "warning_signals",
  "yield_source",
  "yield_type",
  "publication_generation_id",
  "publication_state",
  "pys_at_publish",
  "safety_at_publish",
  "variance_at_publish",
  "pys_inputs_at_publish",
] as const;

const YIELD_HISTORY_DAILY_COLUMNS = [...YIELD_HISTORY_COLUMNS, "snapshot_date"] as const;

interface YieldHistoryCleanupTarget {
  stablecoinId: string;
  sourceKeys: string[];
}

export interface YieldHistoryCleanupRows {
  hourlyRows: YieldHistoryCleanupRow[];
  dailyRows: YieldHistoryCleanupDailyRow[];
}

const nullableFiniteNumber = z.number().finite().nullable();
const yieldHistoryCleanupRowSchema = z.object({
  stablecoin_id: z.string(),
  source_key: z.string().nullable(),
  recorded_at: z.number().finite(),
  source_observed_at: nullableFiniteNumber,
  is_best: z.number().finite(),
  apy: z.number().finite(),
  apy_base: nullableFiniteNumber,
  apy_reward: nullableFiniteNumber,
  exchange_rate: nullableFiniteNumber,
  source_tvl_usd: nullableFiniteNumber,
  data_source: z.string(),
  warning_signals: z.string().nullable(),
  yield_source: z.string().nullable(),
  yield_type: z.string().nullable(),
  publication_generation_id: z.string().nullable(),
  publication_state: z.string().nullable(),
  pys_at_publish: nullableFiniteNumber,
  safety_at_publish: nullableFiniteNumber,
  variance_at_publish: nullableFiniteNumber,
  pys_inputs_at_publish: z.string().nullable(),
}).strict();
export type YieldHistoryCleanupRow = z.infer<typeof yieldHistoryCleanupRowSchema>;

const yieldHistoryCleanupDailyRowSchema = yieldHistoryCleanupRowSchema.extend({
  source_key: z.string(),
  snapshot_date: z.number().int().nonnegative(),
});
export type YieldHistoryCleanupDailyRow = z.infer<typeof yieldHistoryCleanupDailyRowSchema>;

const yieldHistoryCleanupArtifactSchema = z.object({
  version: z.literal(3),
  generatedAt: z.number().finite(),
  operator: z.string().nullable(),
  targets: z.array(z.object({
    stablecoinId: z.string(),
    sourceKeys: z.array(z.string()),
  }).strict()),
  hourlyRowCount: z.number().int().nonnegative(),
  dailyRowCount: z.number().int().nonnegative(),
  hourlyRows: z.array(yieldHistoryCleanupRowSchema),
  dailyRows: z.array(yieldHistoryCleanupDailyRowSchema),
}).strict();
export type YieldHistoryCleanupArtifact = z.infer<typeof yieldHistoryCleanupArtifactSchema>;

export interface YieldHistoryCleanupSummary {
  totalRows: number;
  byStablecoin: Record<string, number>;
  byStablecoinSource: Record<string, number>;
}

export interface YieldHistoryCleanupCliOptions {
  help: boolean;
  sqlitePath: string | null;
  exportPath: string | null;
  restorePath: string | null;
  operator: string | null;
  remote: boolean;
  execute: boolean;
  armWriterPause: boolean;
  clearWriterPause: boolean;
  operationMode: DestructiveOperationMode;
}

export interface YieldHistoryCleanupCliDependencies {
  setWriterPause?: (remote: boolean, operator: string | null) => void;
  clearWriterPause?: (remote: boolean) => void;
  printJson?: (value: unknown) => void;
}

function listYieldHistoryCleanupTargets(): YieldHistoryCleanupTarget[] {
  return Object.entries(YIELD_HISTORY_OWNERSHIP_HANDOFFS).map(([stablecoinId, sourceKeys]) => ({
    stablecoinId,
    sourceKeys,
  }));
}

/** Mirrors buildTargetWhereClause: restore never admits an identity the cleanup would not have deleted. */
function isYieldHistoryCleanupTargetRow(row: { stablecoin_id: string; source_key: string | null }, targets: readonly YieldHistoryCleanupTarget[]): boolean {
  return targets.some((target) => target.stablecoinId === row.stablecoin_id &&
    (row.source_key === null || row.source_key === LEGACY_BEST_YIELD_SOURCE_KEY || target.sourceKeys.includes(row.source_key)));
}

function assertArtifactRowsMatchHandoffs(artifact: YieldHistoryCleanupArtifact): void {
  const targets = listYieldHistoryCleanupTargets();
  for (const tier of ["hourly", "daily"] as const) {
    const identities = new Set<string>();
    for (const row of artifact[`${tier}Rows`]) {
      if (!isYieldHistoryCleanupTargetRow(row, targets)) {
        throw new Error(`Cleanup artifact ${tier} row (${row.stablecoin_id}, ${row.source_key}) is outside the yield-history ownership handoffs`);
      }
      const identity = JSON.stringify([row.stablecoin_id, row.source_key, tier === "hourly" ? row.recorded_at : (row as YieldHistoryCleanupDailyRow).snapshot_date]);
      if (identities.has(identity)) throw new Error(`Cleanup artifact ${tier} row identity ${identity} is duplicated`);
      identities.add(identity);
    }
  }
}

export function parseYieldHistoryCleanupArtifact(value: unknown): YieldHistoryCleanupArtifact {
  if (value != null && typeof value === "object" && "version" in value && (value.version === 1 || value.version === 2)) {
    throw new Error("Cleanup artifact versions 1 and 2 do not preserve complete rows with source_observed_at; restore requires version 3");
  }
  const artifact = yieldHistoryCleanupArtifactSchema.parse(value);
  const expectedTargets = listYieldHistoryCleanupTargets();
  if (JSON.stringify(artifact.targets) !== JSON.stringify(expectedTargets)) {
    throw new Error("Cleanup artifact targets do not match current yield-history ownership handoffs");
  }
  for (const tier of ["hourly", "daily"] as const) {
    const count = artifact[`${tier}RowCount`];
    const rows = artifact[`${tier}Rows`];
    if (count !== rows.length) {
      throw new Error(`Cleanup artifact ${tier}RowCount ${count} does not match rows length ${rows.length}`);
    }
  }
  assertArtifactRowsMatchHandoffs(artifact);
  return artifact;
}

function buildYieldHistoryWriterPausePayload(
  reason = SCRIPT_NAME,
  operator: string | null = null,
  pausedAt = Math.floor(Date.now() / 1000),
) {
  return {
    reason,
    pausedAt,
    operator,
  };
}

function buildTargetWhereClause(target: YieldHistoryCleanupTarget): string {
  const sourceList = target.sourceKeys.map((value) => sqlValue(value)).join(", ");
  const sourceClauses = [
    "source_key IS NULL",
    `source_key = ${sqlValue(LEGACY_BEST_YIELD_SOURCE_KEY)}`,
    ...(target.sourceKeys.length > 0 ? [`source_key IN (${sourceList})`] : []),
  ];
  return `stablecoin_id = ${sqlValue(target.stablecoinId)} AND (${sourceClauses.join(" OR ")})`;
}

function buildSelectSql(target: YieldHistoryCleanupTarget, tier: "hourly" | "daily"): string {
  const table = tier === "hourly" ? "yield_history" : "yield_history_daily";
  const columns = tier === "hourly" ? YIELD_HISTORY_COLUMNS : YIELD_HISTORY_DAILY_COLUMNS;
  // SAFETY: tier selects fixed tables/columns; buildTargetWhereClause quotes values through sqlValue/sqlString.
  return `SELECT ${columns.join(", ")} FROM ${table} WHERE ${buildTargetWhereClause(target)} ORDER BY stablecoin_id ASC, recorded_at ASC, source_key ASC`;
}

function buildDeleteSql(target: YieldHistoryCleanupTarget): string[] {
  const whereClause = buildTargetWhereClause(target);
  return [
    `DELETE FROM yield_history WHERE ${whereClause}`,
    // The daily materialization copies handed-off rows before this purge runs,
    // so both tiers must drop the same key set or de-registering a handoff
    // re-exposes up to a year of suppressed daily rows.
    `DELETE FROM yield_history_daily WHERE ${whereClause}`,
  ];
}

export function summarizeYieldHistoryCleanupRows(rows: readonly YieldHistoryCleanupRow[]): YieldHistoryCleanupSummary {
  const byStablecoin: Record<string, number> = {};
  const byStablecoinSource: Record<string, number> = {};

  for (const row of rows) {
    byStablecoin[row.stablecoin_id] = (byStablecoin[row.stablecoin_id] ?? 0) + 1;
    const sourceKey = row.source_key ?? "null";
    const sourceId = `${row.stablecoin_id}:${sourceKey}`;
    byStablecoinSource[sourceId] = (byStablecoinSource[sourceId] ?? 0) + 1;
  }

  return {
    totalRows: rows.length,
    byStablecoin,
    byStablecoinSource,
  };
}

export function createYieldHistoryCleanupArtifact(
  rows: YieldHistoryCleanupRows,
  operator: string | null,
): YieldHistoryCleanupArtifact {
  return parseYieldHistoryCleanupArtifact({
    version: 3,
    generatedAt: Math.floor(Date.now() / 1000),
    operator,
    targets: listYieldHistoryCleanupTargets(),
    hourlyRowCount: rows.hourlyRows.length,
    dailyRowCount: rows.dailyRows.length,
    ...rows,
  });
}

export function loadCleanupRowsFromSqlite(dbPath: string): YieldHistoryCleanupRows {
  const db = new DatabaseSync(dbPath);
  try {
    const hourlyRows: YieldHistoryCleanupRow[] = [];
    const dailyRows: YieldHistoryCleanupDailyRow[] = [];
    for (const target of listYieldHistoryCleanupTargets()) {
      hourlyRows.push(...db.prepare(buildSelectSql(target, "hourly")).all() as unknown as YieldHistoryCleanupRow[]);
      dailyRows.push(...db.prepare(buildSelectSql(target, "daily")).all() as unknown as YieldHistoryCleanupDailyRow[]);
    }
    return { hourlyRows, dailyRows };
  } finally {
    db.close();
  }
}

export function deleteCleanupRowsFromSqlite(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  let transactionStarted = false;
  try {
    db.exec("BEGIN TRANSACTION;");
    transactionStarted = true;
    for (const target of listYieldHistoryCleanupTargets()) {
      for (const deleteSql of buildDeleteSql(target)) {
        db.exec(deleteSql);
      }
    }
    db.exec("COMMIT;");
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Preserve the original deletion error when rollback also fails.
      }
    }
    throw error;
  } finally {
    db.close();
  }
}

export function restoreCleanupRowsToSqlite(dbPath: string, value: YieldHistoryCleanupArtifact): void {
  const artifact = parseYieldHistoryCleanupArtifact(value);
  const db = new DatabaseSync(dbPath);
  let transactionStarted = false;
  try {
    db.exec("BEGIN TRANSACTION;");
    transactionStarted = true;
    const hourly = db.prepare(`INSERT OR REPLACE INTO yield_history (${YIELD_HISTORY_COLUMNS.join(", ")}) VALUES (${YIELD_HISTORY_COLUMNS.map(() => "?").join(", ")})`);
    const daily = db.prepare(`INSERT OR REPLACE INTO yield_history_daily (${YIELD_HISTORY_DAILY_COLUMNS.join(", ")}) VALUES (${YIELD_HISTORY_DAILY_COLUMNS.map(() => "?").join(", ")})`);
    for (const row of artifact.hourlyRows) {
      hourly.run(...YIELD_HISTORY_COLUMNS.map((column) => row[column]));
    }
    for (const row of artifact.dailyRows) {
      daily.run(...YIELD_HISTORY_DAILY_COLUMNS.map((column) => row[column]));
    }
    db.exec("COMMIT;");
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Preserve the original restore error when rollback also fails.
      }
    }
    throw error;
  } finally {
    db.close();
  }
}

function queryRemoteRows<T>(sql: string, remote: boolean): T[] {
  return createWorkerD1Client(DB_NAME, remote ? "remote" : "local").query<T>(sql);
}

function execRemoteStatements(statements: string[], remote: boolean): void {
  createWorkerD1Client(DB_NAME, remote ? "remote" : "local").executeStatements(
    statements.map((statement) => (statement.endsWith(";") ? statement : `${statement};`)),
    SCRIPT_NAME,
  );
}

function loadCleanupRowsFromWrangler(remote: boolean): YieldHistoryCleanupRows {
  const hourlyRows: YieldHistoryCleanupRow[] = [];
  const dailyRows: YieldHistoryCleanupDailyRow[] = [];
  for (const target of listYieldHistoryCleanupTargets()) {
    hourlyRows.push(...queryRemoteRows<YieldHistoryCleanupRow>(buildSelectSql(target, "hourly"), remote));
    dailyRows.push(...queryRemoteRows<YieldHistoryCleanupDailyRow>(buildSelectSql(target, "daily"), remote));
  }
  return { hourlyRows, dailyRows };
}

function deleteCleanupRowsFromWrangler(remote: boolean): void {
  execRemoteStatements(
    listYieldHistoryCleanupTargets().flatMap((target) => buildDeleteSql(target)),
    remote,
  );
}

function restoreCleanupRowsToWrangler(value: YieldHistoryCleanupArtifact, remote: boolean): void {
  const artifact = parseYieldHistoryCleanupArtifact(value);
  const statements = [
    ...artifact.hourlyRows.map((row) => {
      const values = YIELD_HISTORY_COLUMNS.map((column) => sqlValue(row[column]));
      return `INSERT OR REPLACE INTO yield_history (${YIELD_HISTORY_COLUMNS.join(", ")}) VALUES (${values.join(", ")})`;
    }),
    ...artifact.dailyRows.map((row) => {
      const values = YIELD_HISTORY_DAILY_COLUMNS.map((column) => sqlValue(row[column]));
      return `INSERT OR REPLACE INTO yield_history_daily (${YIELD_HISTORY_DAILY_COLUMNS.join(", ")}) VALUES (${values.join(", ")})`;
    }),
  ];
  execRemoteStatements(statements, remote);
}

function readWriterPauseFromWrangler(remote: boolean): ReturnType<typeof parseYieldHistoryWriterPause> {
  const rows = queryRemoteRows<{ value?: string; updated_at?: number }>(
    // SAFETY: YIELD_HISTORY_CLEANUP_WRITER_PAUSE_KEY is a fixed repo constant,
    // not user input, and sqlValue() still quotes it defensively.
    `SELECT value, updated_at FROM cache WHERE key = ${sqlValue(YIELD_HISTORY_CLEANUP_WRITER_PAUSE_KEY)} LIMIT 1`,
    remote,
  );
  const row = rows[0];
  if (!row || typeof row.value !== "string" || typeof row.updated_at !== "number") {
    return null;
  }
  return parseYieldHistoryWriterPause({ value: row.value, updatedAt: row.updated_at });
}

function setWriterPauseInWrangler(remote: boolean, operator: string | null): void {
  const payload = buildYieldHistoryWriterPausePayload(SCRIPT_NAME, operator);
  execRemoteStatements(
    [
      `INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (${sqlValue(YIELD_HISTORY_CLEANUP_WRITER_PAUSE_KEY)}, ${sqlValue(JSON.stringify(payload))}, ${payload.pausedAt})`,
    ],
    remote,
  );
}

function clearWriterPauseInWrangler(remote: boolean): void {
  execRemoteStatements(
    [
      // SAFETY: YIELD_HISTORY_CLEANUP_WRITER_PAUSE_KEY is a fixed repo constant,
      // not user input, and sqlValue() still quotes it defensively.
      `DELETE FROM cache WHERE key = ${sqlValue(YIELD_HISTORY_CLEANUP_WRITER_PAUSE_KEY)}`,
    ],
    remote,
  );
}

function isYieldWriterActiveInWrangler(remote: boolean): boolean {
  const now = Math.floor(Date.now() / 1000);
  const rows = queryRemoteRows<{ lease_until?: number }>(
    `SELECT lease_until FROM cron_leases WHERE job = 'sync-yield-data' LIMIT 1`,
    remote,
  );
  const leaseUntil = rows[0] && typeof rows[0].lease_until === "number" ? rows[0].lease_until : null;
  return leaseUntil != null && leaseUntil >= now;
}

export function parseYieldHistoryCleanupCliOptions(argv: string[]): YieldHistoryCleanupCliOptions {
  const { mode: operationMode, values } = parseDestructiveOperationArgs({
    argv,
    cliOptions: {
      sqlite: { type: "string" },
      export: { type: "string" },
      restore: { type: "string" },
      operator: { type: "string" },
      "arm-writer-pause": { type: "boolean" },
      "clear-writer-pause": { type: "boolean" },
    },
    conflicts: [
      ["arm-writer-pause", "clear-writer-pause", "restore", "export"],
      ["sqlite", "arm-writer-pause"],
      ["sqlite", "clear-writer-pause"],
    ],
    defaultTarget: "--remote",
    executeAsDryRunWhen: (parsedValues) => (
      typeof parsedValues.sqlite === "string" && typeof parsedValues.restore === "string"
    ),
    scriptName: SCRIPT_NAME,
  });
  const help = values.help === true;

  return {
    help,
    sqlitePath: typeof values.sqlite === "string" ? values.sqlite : null,
    exportPath: typeof values.export === "string" ? values.export : null,
    restorePath: typeof values.restore === "string" ? values.restore : null,
    operator: typeof values.operator === "string" ? values.operator : null,
    remote: operationMode.remote,
    execute: !operationMode.dryRun,
    armWriterPause: values["arm-writer-pause"] === true,
    clearWriterPause: values["clear-writer-pause"] === true,
    operationMode,
  };
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

export async function runYieldHistoryCleanupCli(
  argv: string[],
  dependencies: YieldHistoryCleanupCliDependencies = {},
): Promise<void> {
  const {
    help,
    sqlitePath,
    exportPath,
    restorePath,
    operator,
    remote,
    execute,
    armWriterPause,
    clearWriterPause,
  } = parseYieldHistoryCleanupCliOptions(argv);
  if (writeCliHelpIfRequested({ help }, SCRIPT_USAGE)) return;
  const writeJson = dependencies.printJson ?? printJson;

  if (armWriterPause && sqlitePath) {
    throw new Error("--arm-writer-pause is only supported with Wrangler D1 mode");
  }
  if (clearWriterPause && sqlitePath) {
    throw new Error("--clear-writer-pause is only supported with Wrangler D1 mode");
  }

  if (armWriterPause) {
    if (!execute) {
      writeJson({
        action: "arm-writer-pause",
        mode: "dry-run",
        key: YIELD_HISTORY_CLEANUP_WRITER_PAUSE_KEY,
        operator,
        remote,
      });
      return;
    }
    (dependencies.setWriterPause ?? setWriterPauseInWrangler)(remote, operator);
    writeJson({
      armed: true,
      key: YIELD_HISTORY_CLEANUP_WRITER_PAUSE_KEY,
      operator,
      remote,
    });
    return;
  }

  if (clearWriterPause) {
    if (!execute) {
      writeJson({
        action: "clear-writer-pause",
        mode: "dry-run",
        key: YIELD_HISTORY_CLEANUP_WRITER_PAUSE_KEY,
        remote,
      });
      return;
    }
    (dependencies.clearWriterPause ?? clearWriterPauseInWrangler)(remote);
    writeJson({
      cleared: true,
      key: YIELD_HISTORY_CLEANUP_WRITER_PAUSE_KEY,
      remote,
    });
    return;
  }

  if (restorePath) {
    const artifact = parseYieldHistoryCleanupArtifact(JSON.parse(readFileSync(restorePath, "utf8")));
    if (!sqlitePath) {
      if (!execute) {
        throw new Error("Refusing remote restore without --execute");
      }
      const writerPause = readWriterPauseFromWrangler(remote);
      if (!writerPause) {
        throw new Error("Writer pause guard is not armed. Run --arm-writer-pause before remote restore.");
      }
      if (isYieldWriterActiveInWrangler(remote)) {
        throw new Error("sync-yield-data lease is active; aborting restore.");
      }
    }

    if (sqlitePath) {
      restoreCleanupRowsToSqlite(sqlitePath, artifact);
      writeJson({
        restored: { hourly: artifact.hourlyRowCount, daily: artifact.dailyRowCount },
        mode: "sqlite",
        sqlitePath,
      });
      return;
    }

    restoreCleanupRowsToWrangler(artifact, remote);
    writeJson({
      restored: { hourly: artifact.hourlyRowCount, daily: artifact.dailyRowCount },
      mode: remote ? "wrangler-remote" : "wrangler-local",
    });
    return;
  }

  if (execute && !sqlitePath && !exportPath) {
    // The runbook aborts remote mutation without a persisted rollback artifact;
    // refuse before any remote D1 read, pause check, or lease check.
    throw new Error("Remote cleanup requires --export <artifact> before --execute");
  }

  const beforeRows = sqlitePath ? loadCleanupRowsFromSqlite(sqlitePath) : loadCleanupRowsFromWrangler(remote);
  const beforeArtifact = createYieldHistoryCleanupArtifact(beforeRows, operator);
  const beforeSummary = {
    hourly: summarizeYieldHistoryCleanupRows(beforeRows.hourlyRows),
    daily: summarizeYieldHistoryCleanupRows(beforeRows.dailyRows),
  };

  if (exportPath) {
    writeFileSync(exportPath, JSON.stringify(beforeArtifact, null, 2));
  }

  if (!execute) {
    writeJson({
      mode: sqlitePath ? "sqlite" : remote ? "wrangler-remote" : "wrangler-local",
      targets: listYieldHistoryCleanupTargets(),
      exportPath,
      before: beforeSummary,
    });
    return;
  }

  if (!sqlitePath) {
    const writerPause = readWriterPauseFromWrangler(remote);
    if (!writerPause) {
      throw new Error(`Writer pause guard is not armed. Run --arm-writer-pause before --execute.`);
    }
    if (isYieldWriterActiveInWrangler(remote)) {
      throw new Error("sync-yield-data lease is active; aborting cleanup.");
    }
  }

  if (sqlitePath) {
    deleteCleanupRowsFromSqlite(sqlitePath);
  } else {
    deleteCleanupRowsFromWrangler(remote);
  }

  const afterRows = sqlitePath ? loadCleanupRowsFromSqlite(sqlitePath) : loadCleanupRowsFromWrangler(remote);
  const afterSummary = {
    hourly: summarizeYieldHistoryCleanupRows(afterRows.hourlyRows),
    daily: summarizeYieldHistoryCleanupRows(afterRows.dailyRows),
  };

  writeJson({
    mode: sqlitePath ? "sqlite" : remote ? "wrangler-remote" : "wrangler-local",
    exportPath,
    before: beforeSummary,
    after: afterSummary,
  });
}

const isDirectRun = process.argv[1] != null && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  void runCliEntrypoint(() => runYieldHistoryCleanupCli(process.argv.slice(2)), {
    label: SCRIPT_NAME,
    usage: SCRIPT_USAGE,
  });
}
