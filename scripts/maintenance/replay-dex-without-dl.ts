#!/usr/bin/env node

import { DEX_MEASURED_FRESHNESS_MAX_SEC } from "@shared/types/measured-execution";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  CliUsageError,
  parseStrictCliArgs,
  runDirectCli,
  writeCliHelpIfRequested,
} from "../lib/cli-args.mjs";
import { assertD1Select, decodeD1Envelopes, resolveD1DatabaseId, selectD1Statement } from "../lib/cloudflare-api.ts";
import { readEnvKey } from "../lib/env-local.ts";

const USAGE = `Usage: node --import tsx scripts/maintenance/replay-dex-without-dl.ts <--remote | --local <sqlite> | --snapshot <dir>> [options]

Single-shot read-only replay comparing current DEX liquidity scoring against
a DefiLlama-free candidate inside an in-memory SQLite D1 shim.

Input source (choose exactly one):
      --remote                Load latest published generation + stage + registry + 30d history + quotes from remote D1 (SELECT-only)
      --local <sqlite>        Load snapshot tables read-only from a local SQLite database file
      --snapshot <dir>        Load a previously saved JSON snapshot directory

Options:
      --save-snapshot <dir>   Save the loaded snapshot to <dir> for repeatable offline replays
      --mode <mode>           Replay mode: stage-filter (default, offline) | full-direct (reads live providers)
      --out <path>            Write Markdown (or JSON with --json) report to <path> instead of stdout
      --json                  Emit JSON report instead of Markdown Operator Sign-Off table
  -h, --help                  Show this help`;

const REPLAY_TABLE_NAMES = [
  "dex_liquidity_publication_generations",
  "dex_liquidity",
  "dex_liquidity_scoring_stages",
  "dex_liquidity_scoring_stage_chunks",
  "dex_pool_registry",
  "dex_liquidity_history",
  "surface_publication_generations",
  "dex_measured_execution_target_cohorts",
  "dex_measured_execution_quote_cohorts",
  "dex_measured_execution_targets",
  "dex_measured_execution_quotes",
  "cache",
] as const;

type ReplayTableName = (typeof REPLAY_TABLE_NAMES)[number];
type ReplayMode = "stage-filter" | "full-direct";

export interface ReplaySnapshotManifest {
  schemaVersion: 1;
  capturedAtSec: number;
  sourceKind: "remote" | "local" | "snapshot";
  publishedGenerationId: string | null;
  stageGenerationId: string;
  stageSourceSlotStartedAt: number;
  tableRowCounts: Record<ReplayTableName, number>;
}

export interface ReplaySnapshot {
  manifest: ReplaySnapshotManifest;
  tables: Record<ReplayTableName, Record<string, unknown>[]>;
}

export interface ReplayCliReport {
  mode: ReplayMode;
  sourceKind: ReplaySnapshotManifest["sourceKind"];
  publishedGenerationId: string | null;
  stageGenerationId: string;
  stageSourceSlotStartedAt: number;
  registryEvaluatedAtSec: number;
  modeNotes: string[];
  headline: Record<string, unknown>;
  flaggedCoins: Array<Record<string, unknown>>;
  allCoins: Array<Record<string, unknown>>;
}

interface QueryRunner {
  payloadPageSize?: number;
  selectAll(sql: string, params?: readonly unknown[]): Promise<Record<string, unknown>[]>;
}

const REGISTRY_HORIZON_SEC = 14 * 24 * 3600 + 60;
const HISTORY_WINDOW_SEC = 31 * 86_400;
const MEASURED_SURFACES = ["dex-measured-execution-targets", "dex-measured-execution-quotes"] as const;
const REPLAY_CACHE_KEYS = [
  "stablecoins",
  "fx-rates",
  "dex-independent-token-prices:v2",
] as const;
const REMOTE_PAGE_SIZE = 500;
// Stage chunks and measured cohorts can each carry a 192 KiB JSON envelope.
const PAYLOAD_PAGE_SIZE = 4;

function makeEmptyTables(): Record<ReplayTableName, Record<string, unknown>[]> {
  return {
    dex_liquidity_publication_generations: [],
    dex_liquidity: [],
    dex_liquidity_scoring_stages: [],
    dex_liquidity_scoring_stage_chunks: [],
    dex_pool_registry: [],
    dex_liquidity_history: [],
    surface_publication_generations: [],
    dex_measured_execution_target_cohorts: [],
    dex_measured_execution_quote_cohorts: [],
    dex_measured_execution_targets: [],
    dex_measured_execution_quotes: [],
    cache: [],
  };
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asFiniteInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

async function selectPaged(
  runner: QueryRunner,
  sql: string,
  baseParams: readonly unknown[],
): Promise<Record<string, unknown>[]> {
  const allRows: Record<string, unknown>[] = [];
  let offset = 0;
  while (true) {
    const page = await runner.selectAll(sql, [...baseParams, REMOTE_PAGE_SIZE, offset]);
    allRows.push(...page);
    if (page.length < REMOTE_PAGE_SIZE) break;
    offset += REMOTE_PAGE_SIZE;
  }
  return allRows;
}

async function loadCohorts(runner: QueryRunner, kind: "target" | "quote", generationId: string) {
  const rows: Record<string, unknown>[] = [];
  let coin = "";
  let part = -1;
  while (true) {
    const page = await runner.selectAll(
      kind === "target"
        ? `SELECT * FROM dex_measured_execution_target_cohorts WHERE generation_id = ?
            AND (stablecoin_id, part) > (?, ?) ORDER BY stablecoin_id, part LIMIT ?`
        : `SELECT * FROM dex_measured_execution_quote_cohorts WHERE generation_id = ?
            AND (stablecoin_id, part) > (?, ?) ORDER BY stablecoin_id, part LIMIT ?`,
      [generationId, coin, part, runner.payloadPageSize ?? PAYLOAD_PAGE_SIZE],
    );
    rows.push(...page);
    if (page.length < (runner.payloadPageSize ?? PAYLOAD_PAGE_SIZE)) return rows;
    const last = page.at(-1)!;
    const nextCoin = asString(last.stablecoin_id);
    const nextPart = asFiniteInt(last.part);
    if (!nextCoin || nextPart == null || nextCoin < coin || (nextCoin === coin && nextPart <= part)) {
      throw new Error(`Invalid cohort cursor for ${generationId}`);
    }
    coin = nextCoin;
    part = nextPart;
  }
}

export async function loadSnapshotFromRunner(
  runner: QueryRunner,
  sourceKind: "remote" | "local",
): Promise<ReplaySnapshot> {
  const tables = makeEmptyTables();
  const capturedAtSec = Math.floor(Date.now() / 1000);

  const publishedGenRows = await runner.selectAll(
    `SELECT * FROM dex_liquidity_publication_generations
      WHERE state = 'published'
      ORDER BY published_at DESC, started_at DESC
      LIMIT 1`,
  );
  tables.dex_liquidity_publication_generations = publishedGenRows;
  const publishedGenerationId = asString(publishedGenRows[0]?.generation_id);

  const published = publishedGenRows[0];
  const startedAt = asFiniteInt(published?.started_at);
  if (!published || startedAt == null || publishedGenerationId !== `dex-liquidity-${startedAt}`) {
    throw new Error("Missing or invalid published DEX liquidity generation");
  }
  tables.dex_liquidity = await selectPaged(
    runner,
    `SELECT stablecoin_id, symbol, total_tvl_usd, total_volume_24h_usd, volume_availability_json,
            pool_count, chain_count, liquidity_score, coverage_class, updated_at, publication_state, publication_generation_id,
            json_object('liquidityScoreUnavailableReason',
              json_extract(score_components_json, '$.liquidityScoreUnavailableReason')) AS score_components_json
       FROM dex_liquidity WHERE publication_state = 'published' AND publication_generation_id = ?
       ORDER BY stablecoin_id LIMIT ? OFFSET ?`,
    [publishedGenerationId],
  );
  if (tables.dex_liquidity.length !== published.expected_row_count ||
      !tables.dex_liquidity.some((row) => row.stablecoin_id === "__global__")) {
    throw new Error(`Incomplete published DEX liquidity generation ${publishedGenerationId}`);
  }
  const stageRows = await runner.selectAll(
    `SELECT * FROM dex_liquidity_scoring_stages
      WHERE state = 'consumed' AND sync_started_at = ? LIMIT 2`,
    [startedAt],
  );
  if (stageRows.length !== 1) throw new Error(`Missing or ambiguous consumed stage for ${publishedGenerationId}`);
  const stageRow = stageRows[0];
  const stageGenerationId = asString(stageRow?.generation_id);
  const stageSourceSlotStartedAt = asFiniteInt(stageRow?.source_slot_started_at);
  const syncStartedAt = asFiniteInt(stageRow?.sync_started_at);
  if (!stageRow || stageSourceSlotStartedAt == null || syncStartedAt !== startedAt ||
      stageGenerationId !== `dex-liquidity-scoring-stage:${stageSourceSlotStartedAt}`) {
    throw new Error(`Mismatched stage for ${publishedGenerationId}`);
  }
  tables.dex_liquidity_scoring_stages = [stageRow];
  const chunks = tables.dex_liquidity_scoring_stage_chunks;
  while (true) {
    const page = await runner.selectAll(
      `SELECT * FROM dex_liquidity_scoring_stage_chunks
        WHERE generation_id = ? AND chunk_index >= ? ORDER BY chunk_index LIMIT ?`,
      [stageGenerationId, chunks.length, runner.payloadPageSize ?? PAYLOAD_PAGE_SIZE],
    );
    for (const chunk of page) {
      if (chunk.chunk_index !== chunks.length) throw new Error("Non-contiguous scoring stage");
      chunks.push(chunk);
    }
    if (page.length < (runner.payloadPageSize ?? PAYLOAD_PAGE_SIZE)) break;
  }
  if (!chunks.length || chunks.length !== stageRow.expected_chunk_count) throw new Error("Incomplete scoring stage");

  const registryMinRefreshedAt = Math.max(0, syncStartedAt - REGISTRY_HORIZON_SEC);
  tables.dex_pool_registry = await selectPaged(
    runner,
    `SELECT * FROM dex_pool_registry
      WHERE refreshed_at >= ?
      ORDER BY stablecoin_id ASC, pool_id ASC, source ASC
      LIMIT ? OFFSET ?`,
    [registryMinRefreshedAt],
  );

  const historyMinDate = Math.max(0, stageSourceSlotStartedAt - HISTORY_WINDOW_SEC);
  tables.dex_liquidity_history = await selectPaged(
    runner,
    `SELECT * FROM dex_liquidity_history
      WHERE snapshot_date BETWEEN ? AND ?
      ORDER BY stablecoin_id ASC, snapshot_date ASC
      LIMIT ? OFFSET ?`,
    [historyMinDate, stageSourceSlotStartedAt],
  );

  const [targetSurface, quoteSurface] = MEASURED_SURFACES;
  const surfaces = tables.surface_publication_generations;
  for (const surface of MEASURED_SURFACES) {
    surfaces.push(...await selectPaged(runner,
      `SELECT * FROM surface_publication_generations
        WHERE surface = ? AND state IN ('published', 'superseded') AND published_at BETWEEN ? AND ?
        ORDER BY published_at DESC, generation_id DESC LIMIT ? OFFSET ?`,
      [surface, stageSourceSlotStartedAt - DEX_MEASURED_FRESHNESS_MAX_SEC, stageSourceSlotStartedAt],
    ));
  }
  const targetIds = new Set(surfaces.filter((row) => row.surface === targetSurface).map((row) => row.generation_id));
  for (const quote of surfaces.filter((row) => row.surface === quoteSurface)) {
    const id = asString(JSON.parse(asString(quote.dependency_snapshot_json) ?? "{}")?.targetGenerationId);
    if (!id) throw new Error(`Missing target dependency for ${quote.generation_id}`);
    if (targetIds.has(id)) continue;
    const targets = await runner.selectAll(
      `SELECT * FROM surface_publication_generations WHERE surface = ? AND generation_id = ?
        AND state IN ('published', 'superseded') AND published_at <= ?`, [targetSurface, id, stageSourceSlotStartedAt],
    );
    if (targets.length !== 1) throw new Error(`Missing measured target generation ${id}`);
    targetIds.add(id);
    surfaces.push(...targets);
  }
  for (const surface of surfaces) {
    const id = asString(surface.generation_id);
    if (!id) throw new Error("Missing measured generation ID");
    const kind = surface.surface === targetSurface ? "target" : "quote";
    const cohorts = await loadCohorts(runner, kind, id);
    const count = cohorts.reduce((sum, row) => sum + (asFiniteInt(row.record_count) ?? Number.NaN), 0);
    if (count !== surface.expected_rows || count !== surface.published_rows) {
      throw new Error(`Incomplete measured ${kind} generation ${id}`);
    }
    const dest = kind === "target" ? tables.dex_measured_execution_target_cohorts : tables.dex_measured_execution_quote_cohorts;
    dest.push(...cohorts);
  }

  for (const key of REPLAY_CACHE_KEYS) {
    const rows = await runner.selectAll("SELECT * FROM cache WHERE key = ? LIMIT 1", [key]);
    tables.cache.push(...rows);
  }

  const tableRowCounts = Object.fromEntries(
    REPLAY_TABLE_NAMES.map((name) => [name, tables[name].length]),
  ) as Record<ReplayTableName, number>;

  return {
    manifest: {
      schemaVersion: 1,
      capturedAtSec,
      sourceKind,
      publishedGenerationId,
      stageGenerationId,
      stageSourceSlotStartedAt,
      tableRowCounts,
    },
    tables,
  };
}

export async function loadSnapshotFromLocalSqlite(sqlitePath: string): Promise<ReplaySnapshot> {
  const resolved = path.resolve(sqlitePath);
  const sqlite = new DatabaseSync(resolved, { readOnly: true });
  try {
    const runner: QueryRunner = {
      selectAll: async (sql, params = []) =>
        sqlite.prepare(sql).all(...(params as SQLInputValue[])) as Record<string, unknown>[],
    };
    return await loadSnapshotFromRunner(runner, "local");
  } finally {
    sqlite.close();
  }
}

// Wrangler has no bind interface. Only render parameters of the fixed SELECTs
// above, escaping text literally and rechecking the complete statement.
export function replaySelectSql(sql: string, params: readonly unknown[]): string {
  let index = 0;
  const rendered = sql.replaceAll("?", () => {
    const value = params[index++];
    if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
    if (typeof value === "string" && !value.includes("\0")) return `'${value.replaceAll("'", "''")}'`;
    throw new Error("Invalid replay SELECT parameter");
  });
  if (index !== params.length) throw new Error("Replay SELECT binding mismatch");
  assertD1Select(rendered);
  return rendered;
}

async function loadWranglerSnapshot(): Promise<ReplaySnapshot> {
  const run = promisify(execFile);
  return loadSnapshotFromRunner({
    // Amortize CLI startup. Twenty-four 192 KiB rows fit the bounded JSON buffer.
    payloadPageSize: 24,
    async selectAll(sql, params = []) {
      const command = replaySelectSql(sql, params);
      const { stdout } = await run(path.resolve("node_modules/.bin/wrangler"), [
        "d1", "execute", "DB", "--config", "worker/wrangler.toml", "--remote", "--json", "--command", command,
      ], { timeout: 60_000, maxBuffer: 24 * 1024 * 1024 }).catch(() => {
        throw new Error("Wrangler D1 read failed. Check Wrangler login or supply Cloudflare D1 API credentials.");
      });
      const results = decodeD1Envelopes(JSON.parse(stdout));
      if (results.length !== 1 || results[0]?.success !== true) throw new Error("Invalid Wrangler SELECT result");
      return results[0].results as Record<string, unknown>[];
    },
  }, "remote");
}

export async function loadSnapshotFromRemoteD1(): Promise<ReplaySnapshot> {
  const token = readEnvKey("CLOUDFLARE_API_TOKEN") ?? readEnvKey("CLOUDFLARE_D1_API_TOKEN");
  const accountId = readEnvKey("CLOUDFLARE_ACCOUNT_ID");
  if (!token && !accountId) return loadWranglerSnapshot();
  if (!token || !accountId) {
    throw new Error(
      "Missing CLOUDFLARE_API_TOKEN (or CLOUDFLARE_D1_API_TOKEN) and CLOUDFLARE_ACCOUNT_ID for --remote",
    );
  }
  const databaseId = resolveD1DatabaseId();
  const access = { token, accountId, databaseId };
  const runner: QueryRunner = {
    selectAll: async (sql, params = []) => {
      const statement = await selectD1Statement(access, sql, params);
      return statement.results;
    },
  };
  return loadSnapshotFromRunner(runner, "remote");
}

export function saveSnapshotDir(snapshotDir: string, snapshot: ReplaySnapshot): void {
  const resolvedDir = path.resolve(snapshotDir);
  mkdirSync(resolvedDir, { recursive: true });
  writeFileSync(
    path.join(resolvedDir, "manifest.json"),
    `${JSON.stringify(snapshot.manifest, null, 2)}\n`,
    "utf8",
  );
  for (const tableName of REPLAY_TABLE_NAMES) {
    writeFileSync(
      path.join(resolvedDir, `${tableName}.json`),
      `${JSON.stringify(snapshot.tables[tableName] ?? [])}\n`,
      "utf8",
    );
  }
}

export function loadSnapshotDir(snapshotDir: string): ReplaySnapshot {
  const resolvedDir = path.resolve(snapshotDir);
  const rawManifest = JSON.parse(readFileSync(path.join(resolvedDir, "manifest.json"), "utf8")) as ReplaySnapshotManifest;
  if (rawManifest?.schemaVersion !== 1 || typeof rawManifest.stageGenerationId !== "string") {
    throw new Error(`Invalid replay snapshot manifest in ${resolvedDir}`);
  }
  const tables = makeEmptyTables();
  for (const tableName of REPLAY_TABLE_NAMES) {
    const filePath = path.join(resolvedDir, `${tableName}.json`);
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== rawManifest.tableRowCounts?.[tableName]) {
      throw new Error(`Invalid snapshot table payload in ${filePath}`);
    }
    tables[tableName] = parsed as Record<string, unknown>[];
  }
  return {
    manifest: { ...rawManifest, sourceKind: "snapshot" },
    tables,
  };
}

async function runReplayEngine(snapshot: ReplaySnapshot, mode: ReplayMode): Promise<{
  report: ReplayCliReport;
  markdown: string;
}> {
  // The Worker replay engine uses Worker-only D1 types and worker/src modules,
  // so load it outside the root TypeScript program.
  const workerReplay: {
    replayDexWithoutDlSnapshot(
      input: ReplaySnapshot,
      options?: { mode?: ReplayMode; graphApiKey?: string | null },
    ): Promise<ReplayCliReport>;
    renderDexWithoutDlMarkdown(report: ReplayCliReport): string;
  } = await import(new URL("../../worker/scripts/lib/dex-without-dl-replay.ts", import.meta.url).href);

  const graphApiKey = mode === "full-direct" ? readEnvKey("GRAPH_API_KEY") ?? null : null;
  const report = await workerReplay.replayDexWithoutDlSnapshot(snapshot, { mode, graphApiKey });
  return { report, markdown: workerReplay.renderDexWithoutDlMarkdown(report) };
}

export async function runReplayDexWithoutDlCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      remote: { type: "boolean" },
      local: { type: "string" },
      snapshot: { type: "string" },
      "save-snapshot": { type: "string" },
      mode: { type: "string" },
      out: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;

  const useRemote = values.remote === true;
  const localPath = typeof values.local === "string" ? values.local.trim() : "";
  const snapshotDir = typeof values.snapshot === "string" ? values.snapshot.trim() : "";
  const sourceCount = Number(useRemote) + Number(localPath.length > 0) + Number(snapshotDir.length > 0);
  if (sourceCount !== 1) {
    throw new CliUsageError("Specify exactly one input source: --remote, --local <sqlite>, or --snapshot <dir>");
  }

  const rawMode = typeof values.mode === "string" ? values.mode.trim() : "stage-filter";
  if (rawMode !== "stage-filter" && rawMode !== "full-direct") {
    throw new CliUsageError(`Invalid --mode "${rawMode}": expected "stage-filter" or "full-direct"`);
  }
  const mode: ReplayMode = rawMode;

  const snapshot = useRemote
    ? await loadSnapshotFromRemoteD1()
    : localPath
      ? await loadSnapshotFromLocalSqlite(localPath)
      : loadSnapshotDir(snapshotDir);

  if (typeof values["save-snapshot"] === "string" && values["save-snapshot"].trim().length > 0) {
    saveSnapshotDir(values["save-snapshot"].trim(), snapshot);
  }

  // The Worker logger uses console methods. Keep diagnostics off the report stream.
  const { info, debug, log } = console;
  let result: Awaited<ReturnType<typeof runReplayEngine>>;
  try {
    console.log = console.info = console.debug = console.error.bind(console);
    result = await runReplayEngine(snapshot, mode);
  } finally {
    Object.assign(console, { info, debug, log });
  }
  const { report, markdown } = result;
  const output = values.json === true ? `${JSON.stringify(report, null, 2)}\n` : markdown;

  if (typeof values.out === "string" && values.out.trim().length > 0) {
    const outPath = path.resolve(values.out.trim());
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, output, "utf8");
  } else {
    process.stdout.write(output);
  }
}

runDirectCli(import.meta.url, () => runReplayDexWithoutDlCli(), {
  label: "replay-dex-without-dl",
  usage: USAGE,
});
