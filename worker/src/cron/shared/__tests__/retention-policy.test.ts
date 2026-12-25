import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import {
  CACHE_RETENTION_POLICIES, RETENTION_NON_APPEND_TABLES, retentionPolicyRegistry,
  producerHistoryRetentionPolicy, retentionDeleteStatement, type WindowedRetentionPolicy,
} from "@shared/lib/retention-policy";
import {
  RETENTION_DELETE_BATCH_LIMIT, RETENTION_DELETE_RUN_LIMIT,
  RETENTION_SMALL_DELETE_BATCH_LIMIT, RETENTION_SMALL_DELETE_RUN_LIMIT,
} from "../../../lib/bounded-prune";

const root = path.resolve(__dirname, "../../../../..");
const { sqlite } = createLatestSchemaSqlite();
afterAll(() => sqlite.close());
const registry = retentionPolicyRegistry({
  batchLimit: RETENTION_DELETE_BATCH_LIMIT, runLimit: RETENTION_DELETE_RUN_LIMIT,
  smallBatchLimit: RETENTION_SMALL_DELETE_BATCH_LIMIT, smallRunLimit: RETENTION_SMALL_DELETE_RUN_LIMIT,
}, { safetyScoreJournalSec: 120 * 86_400 });
const registered = (table: string) => registry.find((policy) => policy.table === table);
const tables = readFileSync(path.join(root, "worker/migrations/EXPECTED_SCHEMA.txt"), "utf8")
  .split("\n").filter((line) => line.startsWith("table\t")).map((line) => line.split("\t")[1]);

describe("retention policy registry", () => {
  it("builds separate producer windows and preserves single-window SQL", () => {
    const policy = producerHistoryRetentionPolicy({ batchLimit: 10_000, runLimit: 100_000 });
    for (const window of policy.windows!) {
      const statement = retentionDeleteStatement(policy, 1_793_926_980, window);
      expect(statement.sql).not.toContain(" OR ");
      expect(statement.bindsForLimit(10_000)).toEqual([1_793_926_980 - window.windowSec, 10_000]);
    }
    const single = retentionDeleteStatement({ ...policy, windows: undefined, table: "cron_runs",
      timestampColumn: "started_at", windowSec: 10 }, 100);
    expect(single.sql).toBe("DELETE FROM cron_runs WHERE rowid IN (SELECT rowid FROM cron_runs WHERE (1 = 1 AND started_at < ?) ORDER BY started_at ASC LIMIT ?)");
    expect(single.bindsForLimit(2)).toEqual([90, 2]);
  });

  it("registers every append-only timestamped schema table exactly once, with explicit non-append exclusions", () => {
    const entries = registry.map((policy) => policy.table);
    expect(new Set(entries).size).toBe(entries.length);
    for (const table of tables) {
      const count = entries.filter((entry) => entry === table).length;
      const exclusion = RETENTION_NON_APPEND_TABLES[table];
      expect(count + (exclusion ? 1 : 0), table).toBe(1);
      if (exclusion) expect(exclusion.length, table).toBeGreaterThan(10);
    }
    for (const table of [...entries, ...Object.keys(RETENTION_NON_APPEND_TABLES)]) {
      expect(tables, table).toContain(table);
    }
  });

  it("uses real schema clocks and names an executable owner for every delegated window", () => {
    for (const policy of registry) {
      const columns = sqlite.prepare(`PRAGMA table_info(${policy.table})`).all().map((row) => row.name);
      expect(columns, policy.table).toContain(policy.timestampColumn);
      if (!policy.permanent && "execution" in policy) {
        expect(existsSync(path.join(root, policy.owner)), policy.table).toBe(true);
        for (const part of [policy.windowSec, policy.predicate, policy.batchLimit, policy.runLimit]) {
          expect(part.authority).toBe(policy.owner);
        }
      } else if (!policy.permanent) {
        expect(policy.batchLimit, policy.table).toBeGreaterThan(0);
        expect(policy.runLimit, policy.table).toBeGreaterThanOrEqual(policy.batchLimit);
      }
    }
  });

  it("keeps permanent product histories including daily archives while preserving raw yield age pruners", () => {
    for (const table of [
      "supply_history", "tape_events", "depeg_events", "mint_burn_scan_coverage",
      "dex_liquidity_history", "stress_signal_history", "yield_history_daily",
    ]) {
      expect(registered(table)).toMatchObject({ permanent: true, windowSec: null });
    }
    for (const table of ["yield_source_decisions", "yield_history"]) {
      expect(registered(table)).toMatchObject({ permanent: false, execution: "owner" });
    }
  });

  it("retains both supporter credit ledgers and excludes replaceable writer receipts and alert plans", () => {
    for (const table of ["api_key_donor_credits", "api_key_donor_transfer_credits"]) {
      expect(registered(table)).toMatchObject({ permanent: true, timestampColumn: "credited_at", windowSec: null });
    }
    for (const table of [
      "mint_burn_writer_epoch_coverage", "telegram_reference_alert_plans", "v9_eval_chunks",
      "api_key_request_rate_limit_v2", "api_key_self_serve_issuance_limits",
    ]) {
      expect(RETENTION_NON_APPEND_TABLES[table]).toBeTruthy();
    }
    expect(registered("mint_burn_writer_epoch_hours")).toMatchObject({
      execution: "owner", timestampColumn: "hour_ts", owner: "worker/src/cron/mint-burn/retention.ts",
    });
    for (const table of ["v9_eval_queue_executions", "v9_eval_runs"]) {
      expect(registered(table)).toMatchObject({ owner: "prune-cron-history", windowSec: 14 * 86_400, timestampColumn: "finished_at" });
    }
  });

  it("keeps unresolved materialization debt outside age-based retention", () => {
    // Debt protects raw siblings until the atomic rebuild consumes its key.
    expect(!!registered("mint_burn_dirty_hours")).toBe(false);
    expect(RETENTION_NON_APPEND_TABLES.mint_burn_dirty_hours).toContain("atomic rebuild");
  });

  it("assigns challenger lifecycle retention to its publisher without age-pruning current heads or child rows independently", () => {
    expect(registered("dex_price_challenger_publications_v2")).toMatchObject({
      execution: "owner", permanent: false, timestampColumn: "published_at",
      owner: "worker/src/cron/dex-liquidity/challenger-publish.ts",
    });
    for (const table of ["dex_price_challenger_heads_v2", "dex_price_challenger_payloads_v2"]) {
      expect(!!registered(table)).toBe(false);
      expect(RETENTION_NON_APPEND_TABLES[table]).toBeTruthy();
    }
  });

  it("keeps both sampled stores on the small daily budget and legacy/key stores draining at 35 days", () => {
    for (const [tables, batchLimit, runLimit] of [
      [["api_request_source_samples", "site_data_request_samples"], RETENTION_SMALL_DELETE_BATCH_LIMIT, RETENTION_SMALL_DELETE_RUN_LIMIT],
      [["api_request_consumer_stats", "site_data_request_stats", "api_key_request_stats"], RETENTION_SMALL_DELETE_BATCH_LIMIT, RETENTION_DELETE_RUN_LIMIT],
    ] as const) for (const table of tables) expect(registered(table)).toMatchObject({
      owner: "prune-cron-history", windowSec: 35 * 86_400, timestampColumn: "bucket_start", batchLimit, runLimit,
    });
  });

  it("has no remaining runtime reader or writer of a retired cache version", () => {
    const retired = CACHE_RETENTION_POLICIES.filter((policy) => policy.windowSec == null);
    const files: string[] = [];
    const visit = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.name === "__tests__" || entry.name === "test-helpers") continue;
        const name = path.join(directory, entry.name);
        if (entry.isDirectory()) visit(name);
        else if (entry.name.endsWith(".ts") && !entry.name.includes(".test")) files.push(name);
      }
    };
    visit(path.join(root, "worker/src"));
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const policy of retired) expect(source.includes(policy.key), `${file}: ${policy.key}`).toBe(false);
    }
  });

  it.each([
    ["worker_repair_tasks", "idx_worker_repair_tasks_terminal_updated"],
    ["api_key_monthly_usage", "idx_api_key_monthly_usage_month"],
    ["worker_producer_history", "idx_worker_producer_history_calendar_completed"],
  ])("seeks %s retention through %s without a scan or temp B-tree", (table, index) => {
    const { sql } = retentionDeleteStatement(registered(table) as WindowedRetentionPolicy, 1_793_926_980);
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(0, 1).map((row) => String(row.detail)).join("\n");
    expect(plan.split("\n").some((step) => step.startsWith(`SEARCH ${table} USING `) && step.includes(`INDEX ${index} (`))).toBe(true);
    expect(plan).not.toMatch(/\bSCAN |TEMP B-TREE/);
  });

  it("adds a distinct logical-slot-clock prune index rather than reusing the actual-start index", () => {
    expect(sqlite.prepare("PRAGMA index_info(idx_cron_slot_executions_slot_started_at_prune)").all()
      .map((row) => row.name)).toEqual(["slot_started_at"]);
    expect(sqlite.prepare("PRAGMA index_info(idx_cron_slot_executions_slot_started_at)").all()
      .map((row) => row.name)).toEqual(["slot_key", "started_at"]);
  });
});
