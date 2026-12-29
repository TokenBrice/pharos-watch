import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  DEX_REPLAY_TABLE_NAMES, scoreDexReplay, type DexReplayOptions, type DexReplaySnapshot,
  type DexReplayTableName, type DexWithoutDlReplayReport,
} from "../../src/handlers/dex-replay/dex-without-dl-replay";
import { createFullDirectReplayInjector } from "../../src/handlers/dex-replay/dex-replay-native";

export { DEX_REPLAY_TABLE_NAMES };
export type { DexReplaySnapshot, DexReplayTableName, DexWithoutDlReplayReport };
const ALLOWED_REPLAY_TABLES = new Set<string>(DEX_REPLAY_TABLE_NAMES);

export class ReadOnlyReplayDatabaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadOnlyReplayDatabaseError";
  }
}

const SQL_STRING_OR_COMMENT_RE =
  /'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\//g;
const SQL_WRITE_KEYWORD_RE =
  /\b(?:INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|PRAGMA|ATTACH|DETACH|VACUUM|REINDEX|ANALYZE|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b|\bREPLACE\s+INTO\b/i;

function assertReadOnlySql(sql: string): void {
  const scrubbed = sql.replace(SQL_STRING_OR_COMMENT_RE, (token) => {
    if (token.startsWith("'")) return " 0 ";
    if (token.startsWith('"') || token.startsWith("`") || token.startsWith("[")) return " id ";
    return " ";
  });
  if (
    scrubbed.includes("'") ||
    scrubbed.includes('"') ||
    scrubbed.includes("`") ||
    scrubbed.includes("[") ||
    scrubbed.includes("/*") ||
    !/^\s*(?:SELECT|WITH)\b/i.test(scrubbed) ||
    SQL_WRITE_KEYWORD_RE.test(scrubbed) ||
    /;\s*\S/.test(scrubbed)
  ) {
    throw new ReadOnlyReplayDatabaseError(`Replay D1 shim rejected non-SELECT SQL: ${sql.slice(0, 120)}`);
  }
}

/**
 * Wraps a local `node:sqlite` DatabaseSync behind a strictly read-only
 * `D1Database` shim. Any mutation statement, `.run()`, `.batch()`, or `.exec()`
 * throws `ReadOnlyReplayDatabaseError`.
 */
export function createReadOnlySqliteD1(sqlite: DatabaseSync): D1Database {
  const preparedStatements = new Map<string, StatementSync>();
  const prepareCached = (sql: string): StatementSync => {
    assertReadOnlySql(sql);
    const cached = preparedStatements.get(sql);
    if (cached) return cached;
    const stmt = sqlite.prepare(sql);
    preparedStatements.set(sql, stmt);
    return stmt;
  };

  const makeStatement = (sql: string, boundValues: SQLInputValue[] = []): D1PreparedStatement => ({
    bind: (...args: unknown[]) => makeStatement(sql, args as SQLInputValue[]),
    all: async <T>() => {
      const results = prepareCached(sql).all(...boundValues) as T[];
      return { results, success: true, meta: { rows_written: 0 } } as D1Result<T>;
    },
    first: async <T>(columnName?: string) => {
      const row = prepareCached(sql).get(...boundValues) as Record<string, unknown> | undefined;
      if (!row) return null;
      if (columnName === undefined) return row as T;
      if (!Object.prototype.hasOwnProperty.call(row, columnName)) {
        throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${columnName})`);
      }
      return row[columnName] as T;
    },
    run: async () => {
      throw new ReadOnlyReplayDatabaseError(`Replay D1 shim rejected statement.run() on: ${sql.slice(0, 120)}`);
    },
    raw: async () => {
      throw new ReadOnlyReplayDatabaseError("Replay D1 shim does not support raw()");
    },
  } as unknown as D1PreparedStatement);

  return {
    prepare: (sql: string) => {
      assertReadOnlySql(sql);
      return makeStatement(sql);
    },
    batch: async () => {
      throw new ReadOnlyReplayDatabaseError("Replay D1 shim rejected db.batch()");
    },
    exec: async () => {
      throw new ReadOnlyReplayDatabaseError("Replay D1 shim rejected db.exec()");
    },
    dump: async () => new ArrayBuffer(0),
  } as unknown as D1Database;
}

const WORKER_MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../migrations",
);

let cachedSchemaBytes: Uint8Array | null = null;

function getSchemaTemplateBytes(): Uint8Array {
  if (cachedSchemaBytes) return cachedSchemaBytes;
  const sqlite = new DatabaseSync(":memory:");
  try {
    const migrationFiles = readdirSync(WORKER_MIGRATIONS_DIR)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    for (const file of migrationFiles) {
      sqlite.exec(readFileSync(path.join(WORKER_MIGRATIONS_DIR, file), "utf8"));
    }
    cachedSchemaBytes = sqlite.serialize();
    return cachedSchemaBytes;
  } finally {
    sqlite.close();
  }
}

const SAFE_SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function insertSnapshotRows(
  sqlite: DatabaseSync,
  tableName: DexReplayTableName,
  rows: readonly Record<string, unknown>[],
): void {
  if (rows.length === 0) return;
  if (!ALLOWED_REPLAY_TABLES.has(tableName)) {
    throw new Error(`Disallowed replay table: ${tableName}`);
  }
  const tableColumns = (
    // SAFETY: tableName is guarded by ALLOWED_REPLAY_TABLES.has(tableName) above.
    sqlite.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>
  )
    .map((entry) => entry.name)
    .filter((name) => SAFE_SQL_IDENTIFIER.test(name) && rows.some((row) => Object.hasOwn(row, name)));
  if (tableColumns.length === 0) return;

  const placeholders = tableColumns.map(() => "?").join(", ");
  // SAFETY: tableName is guarded by ALLOWED_REPLAY_TABLES and tableColumns come strictly from PRAGMA table_info.
  const insertStmt = sqlite.prepare(
    `INSERT OR REPLACE INTO ${tableName} (${tableColumns.join(", ")}) VALUES (${placeholders})`,
  );

  sqlite.exec("BEGIN IMMEDIATE");
  try {
    for (const row of rows) {
      const values: SQLInputValue[] = tableColumns.map((col) => {
        const value = row[col];
        if (value === undefined || value === null) return null;
        if (typeof value === "boolean") return value ? 1 : 0;
        if (typeof value === "string" || typeof value === "number" || value instanceof Uint8Array) {
          return value;
        }
        return JSON.stringify(value);
      });
      insertStmt.run(...values);
    }
    sqlite.exec("COMMIT");
  } catch (error) {
    sqlite.exec("ROLLBACK");
    throw error;
  }
}

export function populateReplaySqlite(
  snapshot: DexReplaySnapshot,
  options?: { excludeDlRegistryRows?: boolean },
): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.deserialize(getSchemaTemplateBytes());
    // Disable foreign keys during bulk snapshot hydration so partial table subsets insert in any order.
    sqlite.exec("PRAGMA foreign_keys = OFF");
    for (const tableName of DEX_REPLAY_TABLE_NAMES) {
      const rawRows = snapshot.tables[tableName] ?? [];
      const rows =
        options?.excludeDlRegistryRows && tableName === "dex_pool_registry"
          ? rawRows.filter((row) => row.source !== "dl")
          : rawRows;
      insertSnapshotRows(sqlite, tableName, rows);
    }
    sqlite.exec("PRAGMA foreign_keys = ON");
    sqlite.exec("PRAGMA query_only = ON");
    return sqlite;
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

/** Own the SQLite lifecycle here so replay scoring runs exclusively against a read-only D1 interface. */
export async function replayDexWithoutDlSnapshot(
  snapshot: DexReplaySnapshot,
  options?: DexReplayOptions & { graphApiKey?: string | null },
): Promise<DexWithoutDlReplayReport> {
  const sqlite = populateReplaySqlite(snapshot, { excludeDlRegistryRows: true });
  try {
    const fullDirectInjector = options?.mode === "full-direct"
      ? options.fullDirectInjector ?? createFullDirectReplayInjector(options.graphApiKey ?? null)
      : undefined;
    return await scoreDexReplay(createReadOnlySqliteD1(sqlite), snapshot, { ...options, fullDirectInjector });
  } finally {
    sqlite.close();
  }
}

function formatUsd(value: number | null): string {
  if (value == null) return "n/a";
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  return `${sign}$${Math.round(abs).toLocaleString("en-US")}`;
}

function formatSignedUsd(value: number): string {
  if (value === 0) return "$0";
  return value > 0 ? `+${formatUsd(value)}` : formatUsd(value);
}

function formatSignedPct(value: number | null): string {
  if (value == null) return "—";
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function formatScore(score: number | null): string {
  return score == null ? "NR" : String(score);
}

export function renderDexWithoutDlMarkdown(report: DexWithoutDlReplayReport): string {
  const h = report.headline;
  const stageIso = new Date(report.stageSourceSlotStartedAt * 1000).toISOString();
  const baseVolDisplay =
    h.globalVol24hBaselineUsd != null
      ? formatUsd(h.globalVol24hBaselineUsd)
      : h.globalVol24hBaselinePartialGrossUsd != null
        ? `${formatUsd(h.globalVol24hBaselinePartialGrossUsd)} (partial)`
        : "n/a";
  const candVolDisplay =
    h.globalVol24hCandidateUsd != null
      ? formatUsd(h.globalVol24hCandidateUsd)
      : h.globalVol24hCandidatePartialGrossUsd != null
        ? `${formatUsd(h.globalVol24hCandidatePartialGrossUsd)} (partial)`
        : "n/a";

  const lines: string[] = [
    "# DEX Liquidity Without DefiLlama — Operator Sign-Off Replay",
    "",
    `- **Mode:** \`${report.mode}\` (read-only in-memory SQLite replay, \`measuredTargetPublicationMode = "none"\`)`,
    `- **Source:** \`${report.sourceKind}\``,
    `- **Published generation:** \`${report.publishedGenerationId ?? "none"}\``,
    `- **Scoring stage:** \`${report.stageGenerationId}\` (${stageIso})`,
    `- **Raw census authority:** \`${report.rawCensusAuthority}\`${report.rawCensusAuthority === "unavailable" ? " (stage capture lacks raw provider census keys; negative confirmation skipped)" : ""}`,
    `- **Stage DL pools removed / non-DL staged pools backfilled:** ${h.dlPoolsRemovedFromStage} / ${h.stagedNonDlBackfilledPools}`,
  ];
  for (const note of report.modeNotes) {
    lines.push(`- **Note:** ${note}`);
  }

  lines.push(
    "",
    "## Headline Deltas",
    "",
    "| Metric | Baseline | Without DL | Delta |",
    "| --- | ---: | ---: | ---: |",
    `| Global TVL | ${formatUsd(h.globalTvlBaselineUsd)} | ${formatUsd(h.globalTvlCandidateUsd)} | ${formatSignedUsd(h.globalTvlDeltaUsd)} (${formatSignedPct(h.globalTvlDeltaPct)}) |`,
    `| Global 24h Volume | ${baseVolDisplay} | ${candVolDisplay} | — |`,
    `| Rated Active Coins | ${h.ratedCountBaseline} / ${h.activeCoinCount} | ${h.ratedCountCandidate} / ${h.activeCoinCount} | ${h.ratedCountCandidate - h.ratedCountBaseline >= 0 ? "+" : ""}${h.ratedCountCandidate - h.ratedCountBaseline} (rated->NR: ${h.ratedToNrCount}, NR->rated: ${h.nrToRatedCount}) |`,
    `| Global Pools | ${h.globalPoolCountBaseline} | ${h.globalPoolCountCandidate} | ${h.globalPoolCountCandidate - h.globalPoolCountBaseline >= 0 ? "+" : ""}${h.globalPoolCountCandidate - h.globalPoolCountBaseline} |`,
    `| Global Chains | ${h.globalChainCountBaseline} | ${h.globalChainCountCandidate} | ${h.globalChainCountCandidate - h.globalChainCountBaseline >= 0 ? "+" : ""}${h.globalChainCountCandidate - h.globalChainCountBaseline} |`,
    `| Flagged coins (score change ≥ 2, TVL change ≥ 10% on ≥ $10K, or NR transition) | — | — | ${h.flaggedCoinCount} |`,
    "",
    "## Flagged Active Coins",
    "",
  );

  if (report.flaggedCoins.length === 0) {
    lines.push("_No active coins crossed the Operator Sign-Off delta thresholds._");
  } else {
    lines.push(
      "| Coin | Symbol | Score (Base -> Cand, Δ) | TVL (Base -> Cand, Δ%) | Pools | Coverage | Triggers |",
      "| --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const coin of report.flaggedCoins) {
      const scoreDeltaText =
        coin.scoreDelta == null
          ? (coin.nrTransition ?? "NR")
          : `${coin.scoreDelta > 0 ? "+" : ""}${coin.scoreDelta}`;
      lines.push(
        `| \`${coin.stablecoinId}\` | ${coin.symbol} | ${formatScore(coin.baselineScore)} -> ${formatScore(coin.candidateScore)} (${scoreDeltaText}) | ${formatUsd(coin.baselineTvlUsd)} -> ${formatUsd(coin.candidateTvlUsd)} (${formatSignedPct(coin.tvlDeltaPct)}) | ${coin.baselinePoolCount} -> ${coin.candidatePoolCount} | ${coin.baselineCoverageClass} -> ${coin.candidateCoverageClass} | ${coin.flagReasons.join(", ")} |`,
      );
    }
  }

  lines.push("", "## All active coins", "",
    "| Coin | Baseline score | Candidate score | Score change | Baseline TVL ($) | Candidate TVL ($) | TVL change ($) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const coin of report.allCoins) {
    lines.push(`| ${coin.stablecoinId} | ${formatScore(coin.baselineScore)} | ${formatScore(coin.candidateScore)} | ${coin.scoreDelta ?? coin.nrTransition ?? "—"} | ${coin.baselineTvlUsd.toFixed(2)} | ${coin.candidateTvlUsd.toFixed(2)} | ${coin.tvlDeltaUsd.toFixed(2)} |`);
  }
  return `${lines.join("\n")}\n`;
}
