import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CliUsageError, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";

export function resolveD1DatabaseId(
  env: NodeJS.ProcessEnv = process.env,
  wranglerTomlPath = resolve("worker/wrangler.toml"),
): string | null {
  const envId = env.CLOUDFLARE_D1_DATABASE_ID?.trim();
  if (envId) return envId;
  if (!existsSync(wranglerTomlPath)) return null;
  const config = readFileSync(wranglerTomlPath, "utf8");
  const bindings = config.split(/^\[\[d1_databases\]\]\s*$/m).slice(1).map((section) => section.split(/^\[/m, 1)[0] ?? "");
  const db = bindings.find((section) => /^binding\s*=\s*"DB"\s*$/m.test(section));
  return db?.match(/^database_id\s*=\s*"([0-9a-f-]+)"\s*$/m)?.[1] ?? null;
}

const cronColumns = "job, started_at, duration_ms, status, degraded_reason, worker_version";
export const D1_QUERIES = Object.freeze({
  "cron-recent": `SELECT ${cronColumns} FROM cron_runs ORDER BY started_at DESC, id DESC LIMIT 50`,
  "cron-errors": `SELECT ${cronColumns} FROM cron_runs WHERE status IN ('error','degraded','failed') ORDER BY started_at DESC, id DESC LIMIT 50`,
  "queue-backlog": `SELECT 'reserve' AS consumer, state, count(*) AS outstanding, min(started_at) AS oldest
    FROM reserve_continuation_executions WHERE state != 'finished' GROUP BY state
    UNION ALL SELECT 'v9', state, count(*), min(started_at)
    FROM v9_eval_queue_executions WHERE state != 'finished' GROUP BY state`,
  "depeg-active": "SELECT stablecoin_id, symbol, direction, started_at, peak_deviation_bps FROM depeg_events WHERE ended_at IS NULL ORDER BY started_at",
  "cache-freshness": "SELECT key, updated_at, unixepoch() - updated_at AS age_sec FROM cache ORDER BY updated_at LIMIT 100",
  "table-counts": `SELECT 'cron_runs' AS name, count(*) AS rows FROM cron_runs
    UNION ALL SELECT 'depeg_events', count(*) FROM depeg_events
    UNION ALL SELECT 'cache', count(*) FROM cache
    UNION ALL SELECT 'reserve_continuation_executions', count(*) FROM reserve_continuation_executions
    UNION ALL SELECT 'v9_eval_queue_executions', count(*) FROM v9_eval_queue_executions`,
});

// Internal callers supply repository-owned statements only. Never take SQL from argv.
export async function selectD1(sql: string, local?: string) {
  if (!/^\s*SELECT\s/i.test(sql) || /;|--|\/\*/.test(sql)) throw new Error("Expected one SELECT");
  if (local) {
    const db = new DatabaseSync(local, { readOnly: true });
    try { return db.prepare(sql).all(); } finally { db.close(); }
  }
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  const database = resolveD1DatabaseId();
  if (!account || !database || !token) throw new Error("Missing Cloudflare account, D1 database ID or API token");
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/d1/database/${encodeURIComponent(database)}/query`;
  const response = await fetch(endpoint, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sql }),
  }).catch(() => { throw new Error("D1 transport failed"); });
  const payload = await response.json().catch(() => null);
  const result = payload?.result?.[0];
  if (!response.ok || payload?.success !== true || !Array.isArray(payload.result) || payload.result.length !== 1 ||
      result?.success !== true || !Array.isArray(result.results) ||
      result.results.some((row: unknown) => !row || typeof row !== "object" || Array.isArray(row))) {
    throw new Error(`D1 query failed (HTTP ${response.status})`);
  }
  return result.results as Record<string, unknown>[];
}

runDirectCli(import.meta.url, async () => {
  const { positionals, values } = parseStrictCliArgs(process.argv.slice(2), {
    allowPositionals: true, conflicts: [["local", "execute", "dry-run"]],
    options: { "dry-run": { type: "boolean" }, local: { type: "string" }, execute: { type: "boolean" }, json: { type: "boolean" } },
  });
  if (values.help) {
    console.log("Usage: npm run ops:d1 -- <query-name> [--dry-run | --local <sqlite-path> | --execute] [--json]\n" +
      Object.keys(D1_QUERIES).join(", ") + "\nRemote reads require --execute. Queue backlog covers unfinished D1 executions only.");
    return;
  }
  const [name] = positionals;
  if (positionals.length !== 1 || !Object.hasOwn(D1_QUERIES, name)) throw new CliUsageError("Expected one known query name");
  const sql = D1_QUERIES[name as keyof typeof D1_QUERIES];
  if (!values.execute && !values.local) {
    console.log(values.json ? JSON.stringify({ dryRun: true, name, sql }) : sql);
    return;
  }
  const rows = await selectD1(sql, values.local as string | undefined);
  if (values.json) console.log(JSON.stringify(rows));
  else console.table(rows);
});
