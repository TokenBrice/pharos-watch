import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { checkRemoteD1BaselineLedger, runRemoteD1BaselinePreflight } from "../ci/check-remote-d1-baseline-ledger";
import { parseManifestMigrationRows } from "../ci/check-worker-migrations";

const BASELINE = "0000_baseline.sql";
const ABSORBED = "0228_depeg_resolver_incident_closed_pre_lock.sql";
const TAIL = "0330_public_snapshot_archive.sql";
const MIGRATIONS = [BASELINE, TAIL];
const NEXT = "0331_next.sql";

// Wrangler 4.129.0 execute --json serializes an array of successful query receipts.
function receipt(names: string[]): string {
  return JSON.stringify([{ results: names.map((name) => ({ name })), success: true, meta: { rows_read: names.length } }]);
}

const EXISTING_TABLES = receipt(["cache", "d1_migrations"]);
const check = (tables: string, ledger: string | null, local = MIGRATIONS) =>
  checkRemoteD1BaselineLedger(tables, ledger, local, [ABSORBED]);

describe("remote D1 baseline ledger preflight", () => {
  it("reports a new active migration as pending once every adopted file is recorded", () => {
    const ledger = receipt([...MIGRATIONS, ABSORBED, "0001_initial.sql"]);
    expect(check(EXISTING_TABLES, ledger, [...MIGRATIONS, NEXT])).toEqual([NEXT]);
  });

  it("allows no unapplied migrations without treating an empty receipt as missing evidence", () => {
    expect(check(EXISTING_TABLES, receipt([...MIGRATIONS, ABSORBED]))).toEqual([]);
  });

  it.each([
    [BASELINE, ["0000_old_baseline.sql", ABSORBED, TAIL]],
    [ABSORBED, [BASELINE, "0228_renamed.sql", TAIL]],
    [TAIL, [BASELINE, ABSORBED]],
  ])("rejects a ledger without the exact filename %s", (missing, ledger) => {
    expect(() => check(EXISTING_TABLES, receipt(ledger))).toThrow(new RegExp(`lacks 1 required filenames.*${missing}`));
  });

  it.each<[string, string | null]>([
    [receipt([]), null],
    [receipt(["d1_migrations"]), receipt([])],
    [EXISTING_TABLES, receipt([])],
    [receipt(["cache"]), null],
  ])("fails closed on an absent or empty ledger, with or without application tables", (tables, ledger) => {
    expect(() => check(tables, ledger)).toThrow("reviewed baseline-adoption plan");
  });

  it.each([
    "",
    " \n",
    "\u2705 No migrations to apply!",
    "Migrations to be applied:\n│ Name │\n│ 0000_baseline.sql │",
    "not-json",
    "[]",
    "{}",
    '{"error":"Authentication failed"}',
    '[{"success":false,"results":[]}]',
    '[{"success":true}]',
    '[{"success":true,"results":null}]',
    '[{"success":true,"results":[{}]}]',
    '[{"success":true,"results":[{"name":null}]}]',
    '[{"success":true,"results":[{"name":""}]}]',
    '[{"success":true,"results":[{"name":"0000_baseline.sql "}]}]',
    '[{"success":true,"results":[]},{"success":true,"results":[]}]',
    receipt([BASELINE, BASELINE]),
  ])("fails closed on malformed or unsuccessful ledger output: %s", (output) => {
    expect(() => check(EXISTING_TABLES, output)).toThrow("Cannot parse remote D1");
  });

  it("fails closed on malformed table inventory even with an adopted ledger", () => {
    expect(() => check("[]", receipt([BASELINE]))).toThrow("table inventory");
  });

  it.each<[string, string | null]>([
    [EXISTING_TABLES, null],
    [receipt([]), receipt([BASELINE])],
  ])("rejects missing or contradictory ledger evidence", (tables, ledger) => {
    expect(() => check(tables, ledger)).toThrow("does not match");
  });

  it("rejects a local tree that lacks the exact baseline", () => {
    expect(() => check(EXISTING_TABLES, receipt([BASELINE]), [TAIL])).toThrow("Local migration tree is missing");
  });

  it("lists pending filenames using only table and ledger SELECTs", () => {
    using db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE _cf_KV(id INTEGER PRIMARY KEY AUTOINCREMENT); PRAGMA query_only=ON");
    const query = (sql: string) => JSON.stringify([{ success: true, results: db.prepare(sql).all() }]);
    db.exec(`PRAGMA query_only=OFF; CREATE TABLE cache(value); CREATE TABLE d1_migrations(id, name);
      INSERT INTO d1_migrations VALUES(1, '${BASELINE}'), (2, '${ABSORBED}'), (3, '${TAIL}'); PRAGMA query_only=ON`);
    const before = db.serialize();
    expect(runRemoteD1BaselinePreflight(query, [...MIGRATIONS, NEXT], [ABSORBED])).toEqual([NEXT]);
    expect(db.serialize()).toEqual(before);
  });

  it("does not initialize or query an absent ledger on fresh D1", () => {
    const query = vi.fn<(sql: string) => string>().mockReturnValue(receipt([]));
    expect(() => runRemoteD1BaselinePreflight(query, MIGRATIONS, [ABSORBED])).toThrow("reviewed baseline-adoption plan");
    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1])("propagates failure of remote query %s instead of assuming no pending migrations", (failureIndex) => {
    const query = vi.fn<(sql: string) => string>((sql) => {
      if ((failureIndex === 0 && sql.includes("sqlite_master")) || (failureIndex === 1 && !sql.includes("sqlite_master"))) {
        throw new Error("Wrangler exited 1");
      }
      return EXISTING_TABLES;
    });
    expect(() => runRemoteD1BaselinePreflight(query, MIGRATIONS)).toThrow("Wrangler exited 1");
    expect(query).toHaveBeenCalledTimes(failureIndex + 1);
  });

  it("does not attempt a ledger read after an unparseable table receipt", () => {
    const query = vi.fn<(sql: string) => string>().mockReturnValue("{}");
    expect(() => runRemoteD1BaselinePreflight(query, MIGRATIONS)).toThrow("table inventory");
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("checks both absorbed manifest blocks and hands the workflow a pending count only on success", () => {
    const absorbed = parseManifestMigrationRows(readFileSync("worker/migrations/MANIFEST.md", "utf8"), {
      sectionHeading: "## Squashed Individual Migrations", nextHeading: "## Retired Individual Migrations",
    }).map((row) => row.filename);
    expect(absorbed).toEqual(expect.arrayContaining(["0072_telegram_launch_alerts.sql", ABSORBED]));
    const recorded = [...readdirSync("worker/migrations").filter((name) => name.endsWith(".sql")), ...absorbed];
    const dir = mkdtempSync(join(tmpdir(), "d1-ledger-"));
    try {
      // A stand-in npx serves the receipts, so the real entrypoint runs without Cloudflare.
      writeFileSync(join(dir, "npx"), '#!/bin/sh\ncase "$*" in *sqlite_master*) cat "$0.tables";; *) cat "$0.ledger";; esac\n', { mode: 0o755 });
      writeFileSync(join(dir, "npx.tables"), EXISTING_TABLES);
      const run = (ledger: string[], output: string) => {
        writeFileSync(join(dir, "npx.ledger"), receipt(ledger));
        const { status } = spawnSync(process.execPath, ["--import", "tsx", "scripts/ci/check-remote-d1-baseline-ledger.ts"], {
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: join(dir, output) },
        });
        return [status, existsSync(join(dir, output)) ? readFileSync(join(dir, output), "utf8") : null];
      };
      expect(run(recorded, "complete")).toEqual([0, "pending_migrations=0\n"]);
      expect(run(recorded.filter((name) => name !== "0072_telegram_launch_alerts.sql"), "gap")).toEqual([1, null]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("production deployment baseline gate", () => {
  it("preflights the shared D1 once immediately before applying migrations, using production credentials", () => {
    const workflow = parseYaml(readFileSync(new URL("../../.github/workflows/deploy-cloudflare.yml", import.meta.url), "utf8"));
    const job = workflow.jobs["deploy-worker"];
    const steps = job.steps as Array<{ id?: string; name?: string; run?: string; if?: string; env?: Record<string, string>; "continue-on-error"?: boolean }>;
    const preflight = steps.findIndex((step) => step.run?.includes("npm run check:remote-d1-baseline-ledger"));
    const apply = steps.findIndex((step) => step.run?.includes("d1 migrations apply"));
    expect(preflight).toBeGreaterThan(-1);
    expect(steps[preflight].run).toContain("npm run check:worker-package");
    // Any failed preflight (package or baseline included) exits non-zero, so the apply never runs.
    expect(steps[preflight].run?.trim().split("\n").at(-1)).toBe('exit "${failed}"');
    // Only a proven zero skips the apply; a pending file or a missing count still runs it.
    expect(steps[preflight].id).toBe("worker-preflight");
    expect(steps[apply].if).toBe("${{ (steps.worker-preflight.outputs.pending_migrations || 'unknown') != '0' }}");
    // Only the non-D1 Heavy catalog upload may sit between preflight and apply, and it must fail closed.
    expect(apply).toBe(preflight + 2);
    expect(steps[preflight + 1]?.run).toContain("generate-worker-stablecoin-catalog.ts --upload");
    expect(steps[preflight + 1]?.if).toBeUndefined();
    expect(steps[preflight + 1]?.["continue-on-error"]).not.toBe(true);
    expect(steps.filter((step) => step.run?.includes("d1 migrations apply"))).toHaveLength(1);
    expect(steps[preflight].if).toBeUndefined();
    expect(steps[preflight]["continue-on-error"]).not.toBe(true);
    expect(job.env?.CLOUDFLARE_API_TOKEN).toBeUndefined();
    expect(job.env?.CLOUDFLARE_ACCOUNT_ID).toBeUndefined();
    for (const index of [preflight, apply]) {
      expect(steps[index].env).toMatchObject({
        CLOUDFLARE_API_TOKEN: "${{ secrets.CLOUDFLARE_API_TOKEN }}",
        CLOUDFLARE_ACCOUNT_ID: "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}",
      });
    }
    const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    expect(packageJson.scripts["check:remote-d1-baseline-ledger"])
      .toBe("node --import tsx scripts/ci/check-remote-d1-baseline-ledger.ts");
  });
});
