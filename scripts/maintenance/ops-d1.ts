import { resolveD1DatabaseId, selectD1Statement } from "../lib/cloudflare-api";
import { DatabaseSync } from "node:sqlite";
import { CliUsageError, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";

export { resolveD1DatabaseId } from "../lib/cloudflare-api";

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
  return (await selectD1Statement({ accountId: account, databaseId: database, token }, sql)).results;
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
